#!/usr/bin/env python3
"""ShadiBrain Booster: Context Evictor (LRU and relevance-weighted context pruner, 0 tokens).

Reads a local JSONL session transcript (Claude Code format) and builds a compact
<continuation-packet> for handoffs and compaction restores, under a token cap.

Every fact in the session becomes one entry:
  kind       directive | error | mutated | command | read
  last_seen  transcript position of the last touch (LRU recency)
  pinned     anchors that are never evicted: the first directive (the task), the
             latest directive, and directives that state a hard rule (must, never ...)

Before scoring, the evictor drops facts that are no longer true:
  superseded reads  a file that was read and later edited
  resolved errors   failures cleared by a later passing shell run

Then, while the packet is over the cap, it evicts the unpinned entry with the
lowest score:  KIND_WEIGHT[kind] * recency + RELEVANCE_WEIGHT * query overlap.
Tokens are estimated as chars / 4, the same estimate the rest of ShadiBrain uses.
Every transcript line that matches the pre-commit secret DLP rules is replaced by
[REDACTED <rule>] before it can reach the packet or the --out file.
"""

from __future__ import annotations

import argparse
import functools
import html
import json
import re
import sys
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import sb_git_precommit as precommit
from _paths import claude_dir

DEFAULT_MAX_TOKENS = 1400
CHARS_PER_TOKEN = 4
RELEVANCE_WEIGHT = 2.0
KIND_WEIGHT = {"error": 3.0, "directive": 2.5, "mutated": 2.0, "command": 1.0, "read": 0.5}
SECTIONS = (
    ("directive", "Directives:", "  - "),
    ("error", "Unresolved errors:", "  ! "),
    ("mutated", "Mutated files:", "  - "),
    ("command", "Recent commands:", "  $ "),
    ("read", "Reference files read (unmodified):", "  - "),
)
MAX_TEXT_CHARS = {"directive": 240, "error": 180, "command": 120, "mutated": 240, "read": 240}
READ_TOOLS = frozenset({"Read", "read_file", "view_file"})
EDIT_TOOLS = frozenset({"Edit", "Write", "MultiEdit", "StrReplace", "edit_file", "write_file", "write_to_file"})
SHELL_TOOLS = frozenset({"Bash", "PowerShell", "run_command"})
ERROR_RE = re.compile(r"\b(?:error|exception|traceback|failed|fail|not ok|syntaxerror|typeerror)\b", re.IGNORECASE)
PASS_RE = re.compile(r"\b(?:ok|passed|success)\b|exited with code 0", re.IGNORECASE)
# "# fail 0", "failed: 0", "0 failed": a summary of zero failures is not a failure.
ZERO_FAIL_RE = re.compile(r"\bfail(?:ed|ures?)?\s*[:=]?\s*0\b|\b0\s+(?:failed|failures?)\b", re.IGNORECASE)
ANCHOR_RE = re.compile(r"\b(?:must|never|always|do not|don't)\b", re.IGNORECASE)
TERM_RE = re.compile(r"[a-z0-9_]{3,}")
NOISE_PREFIX = "<task-notification>"
TRUNCATED_TAIL = "\n...</continuation-packet>"


@dataclass(frozen=True)
class Entry:
    kind: str
    text: str
    last_seen: int
    pinned: bool = False


def estimate_tokens(text: str) -> int:
    return (len(text) + CHARS_PER_TOKEN - 1) // CHARS_PER_TOKEN


def find_latest_transcript() -> Path | None:
    projects = claude_dir() / "projects"
    if not projects.is_dir():
        return None
    best: tuple[float, Path] | None = None
    for p in projects.rglob("*.jsonl"):
        try:
            mt = p.stat().st_mtime
        except OSError:
            continue
        if best is None or mt > best[0]:
            best = (mt, p)
    return best[1] if best else None


def _text_of(content: Any) -> str:
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    parts: list[str] = []
    for item in content:
        if isinstance(item, str):
            parts.append(item)
        elif isinstance(item, dict) and item.get("type") == "text":
            parts.append(str(item.get("text") or ""))
        elif isinstance(item, dict) and item.get("type") == "tool_result":
            parts.append(_text_of(item.get("content")))
    return "\n".join(parts)


def _mask_secrets(text: str) -> str:
    """Replace each line that holds a secret with a redaction marker (shared pre-commit DLP rules)."""
    lines = text.splitlines()
    for i, line in enumerate(lines):
        hits = precommit.scan_dlp_line(line)
        if hits:
            lines[i] = f"[REDACTED {hits[0]['rule']}]"
    return "\n".join(lines)


def _one_line(text: str, kind: str) -> str:
    return re.sub(r"\s+", " ", _mask_secrets(text)).strip()[: MAX_TEXT_CHARS[kind]]


class _Session:
    """Mutable scan state for one transcript; `entries()` returns the immutable result."""

    def __init__(self) -> None:
        self.directives: dict[str, int] = {}
        self.errors: list[tuple[str, int]] = []
        self.mutated: dict[str, int] = {}
        self.commands: dict[str, int] = {}
        self.reads: dict[str, int] = {}
        self.shell_ids: set[str] = set()
        self.superseded_reads = 0
        self.resolved_errors = 0
        self.saw_errors = False

    def add_directive(self, raw: str, seq: int) -> None:
        txt = _one_line(raw, "directive")
        if len(txt) > 3 and not txt.startswith(NOISE_PREFIX):
            self.directives.pop(txt, None)  # re-insert so dict order follows the latest touch
            self.directives[txt] = seq

    def add_tool_result(self, block: dict[str, Any], seq: int) -> None:
        out = _text_of(block.get("content"))
        # Only shell output is a run verdict. A Read of a file that says "error" or "ok" is content.
        is_shell = str(block.get("tool_use_id") or "") in self.shell_ids
        verdict = ZERO_FAIL_RE.sub("", out) if is_shell else ""
        if block.get("is_error") or ERROR_RE.search(verdict):
            first = next((ln for ln in (verdict if is_shell else out).splitlines() if ERROR_RE.search(ln)), out[:160])
            if first.strip():
                self.errors.append((_one_line(first, "error"), seq))
                self.saw_errors = True
        elif is_shell and self.errors and PASS_RE.search(out):
            self.resolved_errors += len(self.errors)
            self.errors.clear()

    def add_tool_use(self, block: dict[str, Any], seq: int) -> None:
        name = str(block.get("name") or "")
        inp = block.get("input") if isinstance(block.get("input"), dict) else {}
        # One line only: a newline in a hostile path must not forge extra packet lines.
        path = _one_line(str(inp.get("file_path") or inp.get("Path") or inp.get("path") or ""), "read")
        if name in READ_TOOLS and path:
            if path in self.reads:
                self.superseded_reads += 1  # the earlier read of the same file is stale
            self.reads[path] = seq
        elif name in EDIT_TOOLS and path:
            if self.reads.pop(path, None) is not None:
                self.superseded_reads += 1
            self.mutated[path] = seq
        elif name in SHELL_TOOLS:
            if block.get("id"):
                self.shell_ids.add(str(block["id"]))
            cmd = _one_line(str(inp.get("command") or inp.get("CommandLine") or ""), "command")
            if cmd:
                self.commands.pop(cmd, None)
                self.commands[cmd] = seq

    def entries(self) -> list[Entry]:
        texts = list(self.directives)
        anchors = {t for t in texts if ANCHOR_RE.search(t)}
        if texts:
            anchors.update({texts[0], texts[-1]})
        out = [Entry("directive", t, s, t in anchors) for t, s in self.directives.items()]
        out += [Entry("error", t, s) for t, s in self.errors]
        out += [Entry("mutated", p, s) for p, s in self.mutated.items()]
        out += [Entry("command", c, s) for c, s in self.commands.items()]
        out += [Entry("read", p, s) for p, s in self.reads.items() if p not in self.mutated]
        return out


def scan_transcript(path: Path) -> _Session:
    session = _Session()
    with path.open("r", encoding="utf-8", errors="replace") as fh:
        for seq, line in enumerate(fh):
            try:
                rec = json.loads(line)
            except (ValueError, RecursionError):
                continue  # blank, partial, or hostile line: skip it, keep the rest
            if not isinstance(rec, dict):
                continue
            msg = rec.get("message") if isinstance(rec.get("message"), dict) else rec
            role = msg.get("role") or rec.get("type") or rec.get("role") or ""
            content = msg.get("content")
            blocks = [b for b in content if isinstance(b, dict)] if isinstance(content, list) else []
            if role == "user":
                if isinstance(content, str):
                    session.add_directive(content, seq)
                for b in blocks:
                    if b.get("type") == "text":
                        session.add_directive(str(b.get("text") or ""), seq)
                    elif b.get("type") == "tool_result":
                        session.add_tool_result(b, seq)
            elif role == "assistant":
                for b in blocks:
                    if b.get("type") == "tool_use":
                        session.add_tool_use(b, seq)
    return session


def render_packet(entries: list[Entry], source: str = "transcript", no_open_errors: bool = False) -> str:
    parts = [f'<continuation-packet source="{html.escape(_one_line(source, "read"))}">']
    for kind, title, bullet in SECTIONS:
        rows = sorted((e for e in entries if e.kind == kind), key=lambda e: e.last_seen)
        if rows:
            parts.append(title)
            parts.extend(bullet + e.text for e in rows)
        elif kind == "error" and no_open_errors:
            parts.append("Unresolved errors: none (all prior failures cleared)")
    parts.append("</continuation-packet>")
    return "\n".join(parts)


def _terms(text: str) -> set[str]:
    return set(TERM_RE.findall(text.lower()))


def score(entry: Entry, newest: int, query_terms: set[str]) -> float:
    recency = (entry.last_seen + 1) / (newest + 1)
    relevance = len(query_terms & _terms(entry.text)) / len(query_terms) if query_terms else 0.0
    return KIND_WEIGHT.get(entry.kind, 1.0) * recency + RELEVANCE_WEIGHT * relevance


def prune(
    entries: list[Entry],
    max_tokens: int,
    query: str = "",
    render: Callable[[list[Entry]], str] = render_packet,
) -> tuple[list[Entry], list[Entry]]:
    """Return (kept, evicted). Pinned entries are always kept.

    Evicts the lowest-scoring unpinned entries until render(kept) fits max_tokens.
    Removing an entry never makes the packet longer, so the smallest eviction
    count is found by binary search: O(n log n) renders instead of O(n^2).
    """
    if not entries:
        return [], []
    newest = max(e.last_seen for e in entries)
    terms = _terms(query)
    pinned = [e for e in entries if e.pinned]
    ranked = sorted((e for e in entries if not e.pinned), key=lambda e: (score(e, newest, terms), e.last_seen))

    def fits(k: int) -> bool:
        return estimate_tokens(render(pinned + ranked[k:])) <= max_tokens

    lo, hi = 0, len(ranked)
    while lo < hi:
        mid = (lo + hi) // 2
        if fits(mid):
            hi = mid
        else:
            lo = mid + 1
    kept = sorted(pinned + ranked[lo:], key=lambda e: e.last_seen)
    return kept, ranked[:lo]


def analyze_transcript(path: Path, max_tokens: int = DEFAULT_MAX_TOKENS, query: str = "") -> dict[str, Any]:
    if not path.is_file():
        return {"ok": False, "error": f"transcript not found: {path}"}
    if max_tokens < 16:
        return {"ok": False, "error": f"max_tokens must be at least 16, got {max_tokens}"}

    session = scan_transcript(path)
    render = functools.partial(render_packet, source=path.name, no_open_errors=session.saw_errors and not session.errors)
    entries = session.entries()
    kept, evicted = prune(entries, max_tokens, query, render)
    packet = render(kept)
    pinned_overflow = estimate_tokens(packet) > max_tokens
    if pinned_overflow:
        # Pinned anchors alone exceed the cap. The cap is a hard promise, so cut the tail.
        packet = packet[: max_tokens * CHARS_PER_TOKEN - len(TRUNCATED_TAIL)].rstrip() + TRUNCATED_TAIL

    raw_bytes = path.stat().st_size
    return {
        "ok": True,
        "transcript": str(path),
        "generated": datetime.now(UTC).strftime("%Y-%m-%dT%H:%MZ"),
        "rawBytes": raw_bytes,
        "packetChars": len(packet),
        "maxTokens": max_tokens,
        "estRawTokens": max(1, raw_bytes // CHARS_PER_TOKEN),
        "estPacketTokens": estimate_tokens(packet),
        "reductionPct": round(max(0.0, (1.0 - len(packet) / max(1, raw_bytes)) * 100.0), 1),
        "evictedSupersededReads": session.superseded_reads,
        "evictedResolvedErrors": session.resolved_errors,
        "evictedByCap": len(evicted),
        "keptEntries": len(kept),
        "pinnedEntries": sum(1 for e in kept if e.pinned),
        "pinnedOverflow": pinned_overflow,
        "mutatedFiles": list(session.mutated),
        "openErrors": [t for t, _ in session.errors],
        "packet": packet,
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="sb_context_evictor.py", description="ShadiBrain LRU and relevance-weighted context evictor")
    ap.add_argument("--transcript", default="", help="JSONL session transcript (default: newest under <claude dir>/projects)")
    ap.add_argument("--max-tokens", type=int, default=DEFAULT_MAX_TOKENS, help="Token cap for the packet (chars / 4)")
    ap.add_argument("--query", default="", help="Keep entries that match these words longer")
    ap.add_argument("--out", default="", help="Also write the packet to this file")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)

    tpath = Path(args.transcript) if args.transcript else find_latest_transcript()
    if tpath is None:
        print("No JSONL session transcripts found.", file=sys.stderr)
        return 1
    res = analyze_transcript(tpath, max_tokens=args.max_tokens, query=args.query)
    if not res["ok"]:
        print(res["error"], file=sys.stderr)
        return 1
    if args.out:
        out_p = Path(args.out)
        out_p.parent.mkdir(parents=True, exist_ok=True)
        out_p.write_text(res["packet"] + "\n", encoding="utf-8")
    if args.json:
        print(json.dumps(res, indent=2))
        return 0
    print(res["packet"])
    print(
        f"\n[Evictor: {res['rawBytes']}B -> {res['packetChars']}B ({res['reductionPct']}% smaller); "
        f"evicted {res['evictedSupersededReads']} superseded reads, {res['evictedResolvedErrors']} resolved errors, "
        f"{res['evictedByCap']} entries over the {res['maxTokens']}-token cap]"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
