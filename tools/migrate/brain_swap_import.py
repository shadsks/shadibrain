#!/usr/bin/env python3
"""ShadiBrain legacy memory importer: claude-mem SQLite + mem0 JSON -> Markdown vault notes.

Read-only on ~/.claude-mem and mem0. Idempotent: note paths derive from record
ids, so a re-run rewrites the same files (and skips files whose bytes match).

Usage:
  python -I brain_swap_import.py --vault DIR [--db-dir DIR] [--archive ZIP]
                                 [--mem0-json FILE | --mem0-from-archive ZIP]
                                 [--user-id ID] [--force] [--final] [--keep-temp]
  python -I brain_swap_import.py --verify-live [--db-dir DIR] --archive ZIP

Steps: take ONE consistent SQLite backup of the db into a new temp dir, load or
fetch mem0 records in full, zip both into a raw offline archive outside the vault,
import redacted Markdown notes into the vault, and verify vault == snapshot per kind.
An existing archive is never overwritten without --force; a read-only one never.
Secrets are redacted as [REDACTED]; counts per pattern are printed, never values.
"""
from __future__ import annotations

import argparse
import difflib
import hashlib
import json
import os
import re
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
import zipfile
from collections import Counter, defaultdict
from datetime import UTC, datetime
from datetime import date as _date
from pathlib import Path

EM_DASH = chr(0x2014)
MAX_NAME = 120
MAX_PATH = 245
SPLIT_BYTES = 500_000
REDACTED = "[REDACTED]"
CATEGORY = "[[ShadiBrain]]"
ILLEGAL = re.compile(r'[\\/:*?"<>|#^\[\]{}\x00-\x1f]')
REL = "References/claude-mem"
WINDOWS_DEVICES = {
    "CON",
    "PRN",
    "AUX",
    "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}
TABLES = (
    "observations",
    "session_summaries",
    "user_prompts",
    "work_state_entries",
    "tool_uses",
    "sdk_sessions",
    "deliverables",
)
KINDS = TABLES[:4]
MEM0_FILES = ("mem0-list.json", "mem0-records.json")
FILES_PREFIX = "claude-mem-files/"
EXCLUDE_TOP = {"chroma", "claude-mem.db", "claude-mem.db-wal", "claude-mem.db-shm"}

# ---------------------------------------------------------------- redaction

EMAIL_ALLOW_DOMAINS = {
    "example.com",
    "example.org",
    "example.net",
    "anthropic.com",
    "localhost",
    "users.noreply.github.com",
}
EMAIL_RE = re.compile(
    r"(?<![\w.+%-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}"
)
ASSIGN_RE = re.compile(
    r"""(\b[\w-]{0,40}(?:password|passwd|passphrase|secret|token(?!s\b)|api[_-]?key|apikey
    |authorization|access[_-]?key|private[_-]?key)[\w-]{0,40}["']?\s*[:=]\s*["']?)
    (?!\[REDACTED\]|\$|<|\{|process\.env|os\.environ|bearer\b|null\b|none\b|true\b|false\b
    |string\b|undefined\b)([^\s"',;)}\]]{6,})""",
    re.IGNORECASE | re.VERBOSE,
)

# Specific secret shapes ordered before generic assignments (matches src/core/lib.js).
SECRET_PATTERNS: list[tuple[str, re.Pattern[str], str]] = [
    (
        "private-key-block",
        re.compile(
            r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|\Z)"
        ),
        REDACTED,
    ),
    ("jwt", re.compile(r"\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}"), REDACTED),
    (
        "github-token",
        re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,})"),
        REDACTED,
    ),
    ("mem0-key", re.compile(r"\bm0-[A-Za-z0-9_-]{20,}"), REDACTED),
    ("sk-key", re.compile(r"\bsk-[A-Za-z0-9_-]{16,}"), REDACTED),
    ("stripe-key", re.compile(r"\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}"), REDACTED),
    ("aws-key", re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"), REDACTED),
    ("slack-token", re.compile(r"\bxox[baprs]-[\w-]{10,}"), REDACTED),
    ("google-key", re.compile(r"\bAIza[\w-]{30,}"), REDACTED),
    ("google-oauth", re.compile(r"\bya29\.[\w-]{20,}"), REDACTED),
    (
        "other-token",
        re.compile(r"\b(?:npm_[A-Za-z0-9]{30,}|hf_[A-Za-z0-9]{30,}|glpat-[\w-]{20,})"),
        REDACTED,
    ),
    ("bearer", re.compile(r"(?i)\bbearer\s+[\w.~+/=-]{16,}"), "Bearer " + REDACTED),
    (
        "url-password",
        re.compile(r"(://[^/\s:@]+:)[^/\s@]+(@)"),
        r"\1" + REDACTED + r"\2",
    ),
]

IDENTIFIER_RES = (
    re.compile(r"[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+"),
    re.compile(r"[A-Z]{6,}"),
    re.compile(r"[a-z]{2,}(?:[A-Z][a-z]{2,})+"),
    re.compile(r"[a-z]{2,}(?:_[a-z]{2,})+"),
)
REDACTION_COUNTS: Counter[str] = Counter()


def is_identifier(value: str) -> bool:
    v = value.removesuffix("()").removesuffix("(")
    return any(rx.fullmatch(v) for rx in IDENTIFIER_RES)


def redact_assignments(text: str) -> tuple[str, int]:
    """Redact key=value secrets while preserving code-shaped identifier values."""
    n = 0

    def sub(m: re.Match[str]) -> str:
        nonlocal n
        if is_identifier(m.group(2)):
            return m.group(0)
        n += 1
        return m.group(1) + REDACTED

    return ASSIGN_RE.sub(sub, text), n


def _email_sub(m: re.Match[str], counts: Counter[str]) -> str:
    domain = m.group(0).rsplit("@", 1)[1].lower()
    if domain in EMAIL_ALLOW_DOMAINS:
        return m.group(0)
    counts["email"] += 1
    return REDACTED


def clean(text: str | None, count: bool = True) -> str:
    """Redact secrets and normalize em-dashes. Never returns None."""
    if not text:
        return ""
    counts: Counter[str] = REDACTION_COUNTS if count else Counter()
    for name, rx, repl in SECRET_PATTERNS:
        text, n = rx.subn(repl, text)
        counts[name] += n
    text, n = redact_assignments(text)
    counts["assignment"] += n
    text = EMAIL_RE.sub(lambda m: _email_sub(m, counts), text)
    if EM_DASH in text:
        counts["em-dash-replaced"] += text.count(EM_DASH)
        text = re.sub(r"\s*" + EM_DASH + r"\s*", ", ", text)
    return text


# ------------------------------------------------------------------ helpers


class Date(str):
    """Marks a YAML value to be written unquoted."""


def proj_key(raw: str | None) -> str:
    """Folder-safe project key: first path segment, no leading dot, no Windows device names."""
    raw = (raw or "").strip()
    seg = ILLEGAL.sub("-", raw.split("/")[0]).strip(" .")
    if raw.startswith("."):
        seg = "dot-" + seg
    head, dot, tail = seg.partition(".")
    if head.upper() in WINDOWS_DEVICES:
        seg = head + "_" + dot + tail
    return seg or "unknown"


def safe_title(text: str | None, limit: int) -> str:
    cleaned = clean(text, count=False)
    t = ILLEGAL.sub(" ", cleaned.splitlines()[0]) if cleaned else ""
    t = re.sub(r"[`%]", "", t)
    t = re.sub(r"\s+", " ", t).strip(" .")
    if len(t) > limit:
        t = t[:limit].rsplit(" ", 1)[0].strip(" .") or t[:limit]
    return t or "untitled"


def jlist(raw: str | None) -> list[str]:
    if not raw:
        return []
    try:
        val = json.loads(raw)
    except json.JSONDecodeError:
        return [raw]
    if isinstance(val, list):
        return [str(x) for x in val if x not in (None, "")]
    return [str(val)]


def yaml_value(v: object) -> str:
    if isinstance(v, Date):
        return str(v)
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, int):
        return str(v)
    return json.dumps(v, ensure_ascii=False)


def frontmatter(props: dict[str, object]) -> str:
    lines = ["---"]
    for k, v in props.items():
        if isinstance(v, list):
            if not v:
                lines.append(f"{k}: []")
            else:
                lines.append(f"{k}:")
                lines.extend(f"  - {yaml_value(x)}" for x in v)
        else:
            lines.append(f"{k}: {yaml_value(v)}")
    lines.append("---")
    return "\n".join(lines) + "\n"


def quote(text: str) -> str:
    """Blockquote every line so source headings never break note structure."""
    return "\n".join("> " + ln if ln else ">" for ln in text.splitlines()) or ">"


class Writer:
    def __init__(self, dry_run: bool = False, max_preview: int = 25) -> None:
        self.stats: Counter[str] = Counter()
        self.dry_run = dry_run
        self.max_preview = max_preview
        self.diff_preview: list[dict[str, object]] = []

    def _record_preview(
        self,
        path: Path,
        action: str,
        before_text: str | None,
        after_text: str | None,
    ) -> None:
        if len(self.diff_preview) >= self.max_preview:
            return
        entry: dict[str, object] = {
            "path": path.as_posix(),
            "action": action,
            "before_bytes": (
                len(before_text.encode("utf-8")) if before_text is not None else 0
            ),
            "after_bytes": (
                len(after_text.encode("utf-8")) if after_text is not None else 0
            ),
        }
        if action == "update" and before_text is not None and after_text is not None:
            diff_lines = list(
                difflib.unified_diff(
                    before_text.splitlines(),
                    after_text.splitlines(),
                    fromfile="before",
                    tofile="after",
                    n=1,
                    lineterm="",
                )
            )
            entry["diff_sample"] = diff_lines[:12]
        self.diff_preview.append(entry)

    def write(self, path: Path, text: str) -> None:
        if len(str(path)) > MAX_PATH:
            raise ValueError(f"path too long ({len(str(path))}): {path}")
        data = text.encode("utf-8")
        existed = path.exists()
        if existed and path.read_bytes() == data:
            self.stats["unchanged"] += 1
            return
        action = "update" if existed else "create"
        if self.dry_run:
            before = (
                path.read_text(encoding="utf-8", errors="replace") if existed else None
            )
            self._record_preview(path, action, before, text)
            self.stats["updated" if existed else "created"] += 1
            return
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        self.stats["updated" if existed else "created"] += 1

    def write_record(self, folder: Path, stem: str, rid: object, text: str) -> None:
        """Write `<folder>/<stem>.md`; remove stale renamed notes for the same record id."""
        for old in folder.glob(f"????-??-?? {rid} *.md"):
            if old.stem != stem:
                if self.dry_run:
                    self._record_preview(
                        old,
                        "remove_stale",
                        old.read_text(encoding="utf-8", errors="replace"),
                        None,
                    )
                else:
                    old.unlink()
                self.stats["removed_stale"] += 1
        self.write(folder / f"{stem}.md", text)


def note_name(day: str, rid: object, title: str | None, dirpath: Path) -> str:
    head = f"{day} {rid} "
    room = min(MAX_NAME - len(head), MAX_PATH - len(str(dirpath)) - 5 - len(head))
    return head + safe_title(title, max(room, 10))


def link_or_code(path_str: str, vault: Path) -> str:
    try:
        p = Path(path_str)
        if (
            p.suffix == ".md"
            and p.is_absolute()
            and p.is_relative_to(vault)
            and p.exists()
        ):
            return f"[[{p.stem}]]"
    except (OSError, ValueError):
        return f"`{clean(path_str)}`"
    return f"`{clean(path_str)}`"


# ------------------------------------------------------------------ renderers


def render_observation(r: sqlite3.Row, vault: Path, summaries: list[str]) -> str:
    files_r, files_m = jlist(r["files_read"]), jlist(r["files_modified"])
    props: dict[str, object] = {
        "categories": [CATEGORY],
        "source": "claude-mem",
        "cm_id": r["id"],
        "type": r["type"],
        "project": r["project"],
        "created": Date(r["created_at"][:10]),
        "session": r["memory_session_id"],
        "concepts": [clean(c, count=False) for c in jlist(r["concepts"])],
    }
    if r["prompt_number"] is not None:
        props["prompt_number"] = r["prompt_number"]
    if r["generated_by_model"]:
        props["generated_by_model"] = clean(r["generated_by_model"], count=False)
    if r["metadata"]:
        props["metadata"] = clean(r["metadata"], count=False)
    props["files"] = [clean(f, count=False) for f in dict.fromkeys(files_r + files_m)]
    out = [frontmatter(props), f"# {clean(r['title'])}\n"]
    if r["subtitle"]:
        out.append(f"*{clean(r['subtitle'])}*\n")
    body = r["narrative"] or r["text"]
    if body:
        out.append("## Narrative\n\n" + clean(body) + "\n")
    facts = jlist(r["facts"])
    if facts:
        out.append(
            "## Facts\n\n"
            + "\n".join("- " + clean(f).replace("\n", "\n  ") for f in facts)
            + "\n"
        )
    if files_r or files_m:
        out.append("## Files\n")
        for label, group in (("Read", files_r), ("Modified", files_m)):
            if group:
                out.append(
                    f"{label}:\n\n"
                    + "\n".join("- " + link_or_code(f, vault) for f in group)
                    + "\n"
                )
    if summaries:
        out.append(
            "## Session\n\n" + "\n".join(f"- Summary: [[{s}]]" for s in summaries) + "\n"
        )
    return "\n".join(out)


SUMMARY_SECTIONS = [
    ("request", "Request"),
    ("investigated", "Investigated"),
    ("learned", "Learned"),
    ("completed", "Completed"),
    ("next_steps", "Next steps"),
    ("notes", "Notes"),
]


def render_summary(r: sqlite3.Row, obs_stems: list[str]) -> str:
    files = [
        clean(f, count=False)
        for f in dict.fromkeys(jlist(r["files_read"]) + jlist(r["files_edited"]))
    ]
    props: dict[str, object] = {
        "categories": [CATEGORY],
        "source": "claude-mem",
        "cm_id": r["id"],
        "type": "session-summary",
        "project": r["project"],
        "created": Date(r["created_at"][:10]),
        "session": r["memory_session_id"],
        "prompt_number": r["prompt_number"] or 0,
        "files": files,
    }
    out = [frontmatter(props), f"# {safe_title(r['request'], 100)}\n"]
    for col, label in SUMMARY_SECTIONS:
        if r[col]:
            out.append(f"## {label}\n\n{clean(r[col])}\n")
    if obs_stems:
        out.append(
            f"## Observations ({len(obs_stems)})\n\n"
            + "\n".join(f"- [[{s}]]" for s in obs_stems)
            + "\n"
        )
    return "\n".join(out)


def render_work_fields(raw: str) -> str:
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return clean(raw)
    if not isinstance(data, dict):
        return clean(json.dumps(data, ensure_ascii=False))
    lines = []
    for k, v in data.items():
        val = v if isinstance(v, str) else json.dumps(v, ensure_ascii=False)
        lines.append(f"- **{k}**: " + clean(val).replace("\n", "\n  "))
    return "\n".join(lines)


def write_chronological(
    w: Writer,
    folder: Path,
    key: str,
    base: str,
    kind: str,
    entries: list[tuple[str, str]],
) -> None:
    def doc(title: str, items: list[tuple[str, str]]) -> str:
        props = {
            "categories": [CATEGORY],
            "source": "claude-mem",
            "type": kind,
            "project": key,
            "created": Date(items[0][0][:10]),
            "entries": len(items),
        }
        return (
            frontmatter(props)
            + f"# {title}\n\n"
            + "\n\n".join(b for _, b in items)
            + "\n"
        )

    entries = sorted(entries, key=lambda e: e[0])
    single = doc(f"{key} {base}", entries)
    split = len(single.encode("utf-8")) > SPLIT_BYTES
    months: dict[str, list[tuple[str, str]]] = defaultdict(list)
    for e in entries:
        months[e[0][:7]].append(e)
    keep = {f"{base} {m}.md" for m in months} if split else set()
    for old in folder.glob(f"{base} 20??-??.md"):
        if old.name not in keep and not getattr(w, "dry_run", False):
            old.unlink()
    if not split:
        w.write(folder / f"{base}.md", single)
        return
    for month, items in months.items():
        w.write(folder / f"{base} {month}.md", doc(f"{key} {base} {month}", items))
    idx = [
        frontmatter(
            {
                "categories": [CATEGORY],
                "source": "claude-mem",
                "type": kind + "-index",
                "project": key,
                "created": Date(entries[0][0][:10]),
                "entries": len(entries),
            }
        ),
        f"# {key} {base}\n",
        "Split by month (file size limit).\n",
    ]
    idx += [
        f"- [[{REL}/{key}/{base} {m}|{base} {m}]] ({len(items)} entries)"
        for m, items in months.items()
    ]
    w.write(folder / f"{base}.md", "\n".join(idx) + "\n")


# ------------------------------------------------------------------ main flow


def snapshot(src: Path) -> Path:
    """Take one consistent read-only SQLite backup into a new temp dir."""
    dest = Path(tempfile.mkdtemp(prefix="sb-migrate-"))
    ro = out = None
    try:
        db_file = src / "claude-mem.db"
        ro = sqlite3.connect(
            f"{db_file.resolve().as_uri()}?mode=ro", uri=True, timeout=60
        )
        out = sqlite3.connect(dest / "claude-mem.db")
        ro.backup(out)
        out.execute("pragma journal_mode=delete")
    except BaseException:
        shutil.rmtree(dest, ignore_errors=True)
        raise
    finally:
        for c in (out, ro):
            if c is not None:
                c.close()
    return dest


def readme_path(archive: Path) -> Path:
    return archive.with_name(archive.name + ".README.txt")


def check_archive_target(archive: Path, force: bool) -> None:
    readme = readme_path(archive)
    if readme.exists() and not os.access(readme, os.W_OK):
        raise SystemExit(f"refusing: README is read-only: {readme}")
    if not archive.exists():
        return
    if not os.access(archive, os.W_OK):
        raise SystemExit(f"refusing: archive is read-only (final?): {archive}")
    if not force:
        raise SystemExit(
            f"refusing: archive exists, pass --force to replace it: {archive}"
        )


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def extra_items(db_dir: Path) -> list[Path]:
    return sorted(p for p in db_dir.iterdir() if p.name not in EXCLUDE_TOP)


def item_stats(item: Path) -> dict[str, object]:
    if item.is_dir():
        files = [f for f in item.rglob("*") if f.is_file()]
        return {
            "item": item.name,
            "kind": "dir",
            "files": len(files),
            "bytes": sum(f.stat().st_size for f in files),
        }
    return {
        "item": item.name,
        "kind": "file",
        "files": 1,
        "bytes": item.stat().st_size,
    }


def zip_item(z: zipfile.ZipFile, item: Path) -> None:
    for p in [item, *sorted(item.rglob("*"))]:
        arc = FILES_PREFIX + p.relative_to(item.parent).as_posix()
        z.write(p, arc + "/" if p.is_dir() else arc)


def build_archive(
    snap: Path,
    extras: list[Path],
    archive: Path,
    force: bool = False,
    items: list[Path] = (),
) -> tuple[int, str]:
    check_archive_target(archive, force)
    archive.parent.mkdir(parents=True, exist_ok=True)
    part = archive.with_name(archive.name + ".part")
    try:
        with zipfile.ZipFile(part, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
            for f in sorted(snap.iterdir()):
                z.write(f, f.name)
            for f in extras:
                z.write(f, f.name)
            for item in items:
                zip_item(z, item)
    except BaseException:
        part.unlink(missing_ok=True)
        raise
    os.replace(part, archive)
    return archive.stat().st_size, sha256_of(archive)


def _mem0(args: list[str]) -> dict:
    exe = shutil.which("mem0")
    if not exe:
        raise SystemExit("mem0 CLI not found on PATH")
    env = {**os.environ, "PYTHONUTF8": "1"}
    res = subprocess.run(
        [exe, *args], capture_output=True, env=env, timeout=120, check=False
    )
    if res.returncode != 0:
        raise SystemExit(f"mem0 {args[0]} failed (exit {res.returncode})")
    return json.loads(res.stdout.decode("utf-8")) | {"_raw": res.stdout}


def fetch_mem0(work: Path, user_id: str) -> dict:
    listing = _mem0(["list", "--user-id", user_id, "--json"])
    (work / "mem0-list.json").write_bytes(listing.pop("_raw"))
    if listing.get("count") != len(listing["data"]):
        raise SystemExit(
            f"mem0 list count {listing.get('count')} != {len(listing['data'])} records"
        )
    records = []
    for item in listing["data"]:
        got = _mem0(["get", item["id"], "--json"])
        rec = got["data"]
        if rec.get("id") != item["id"]:
            raise SystemExit("mem0 get returned a different record than requested")
        records.append(rec)
    out = {"status": "success", "count": len(records), "data": records}
    (work / "mem0-records.json").write_text(
        json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8"
    )
    return out


def _existing_created(path: Path) -> str | None:
    if not path.is_file():
        return None
    m = re.search(
        r"^created: (\d{4}-\d{2}-\d{2})\s*$",
        path.read_text(encoding="utf-8"),
        re.MULTILINE,
    )
    return m.group(1) if m else None


def import_mem0(w: Writer, data: dict, vault: Path, user_id: str = "default") -> list[str]:
    folder = vault / "References" / "mem0"
    stems: list[str] = []
    for m in data["data"]:
        day = (m.get("created_at") or "")[:10] or "0000-00-00"
        stem = note_name(day, m["id"][:8], m["memory"], folder)
        meta = m.get("metadata") or {}
        mtype = meta.get("type") if isinstance(meta, dict) else None
        props: dict[str, object] = {
            "categories": [CATEGORY],
            "source": "mem0",
            "mem0_id": m["id"],
            "type": clean(str(mtype), count=False) if mtype else "memory",
            "mem0_categories": [
                clean(c, count=False) for c in m.get("categories") or []
            ],
            "created": Date(day),
        }
        if m.get("updated_at"):
            props["updated_at"] = m["updated_at"]
        if meta:
            props["metadata"] = clean(json.dumps(meta, ensure_ascii=False))
        body = (
            frontmatter(props)
            + f"# {safe_title(m['memory'], 80)}\n\n"
            + clean(m["memory"])
            + f"\n\nOriginal timestamp: {m.get('created_at', '')}\n"
        )
        w.write_record(folder, stem, m["id"][:8], body)
        stems.append(stem)
    index_path = folder / "mem0 index.md"
    idx = [
        frontmatter(
            {
                "categories": [CATEGORY],
                "source": "mem0",
                "type": "index",
                "created": Date(
                    _existing_created(index_path) or _date.today().isoformat()
                ),
            }
        ),
        "# mem0 index\n",
        f"{len(stems)} memories imported from mem0 (user id `{user_id}`).\n",
    ]
    idx += [f"- [[{s}]]" for s in sorted(stems)]
    w.write(index_path, "\n".join(idx) + "\n")
    return stems


def import_claude_mem(
    w: Writer, con: sqlite3.Connection, vault: Path
) -> dict[str, Counter[str]]:
    base = vault / "References" / "claude-mem"
    con.row_factory = sqlite3.Row
    stats: dict[str, Counter[str]] = defaultdict(Counter)
    months: dict[str, Counter[str]] = defaultdict(Counter)
    types: dict[str, Counter[str]] = defaultdict(Counter)
    session_stems: dict[str, list[str]] = defaultdict(list)
    obs_by_session: dict[str, list[str]] = defaultdict(list)
    sums_by_session: dict[str, list[str]] = defaultdict(list)
    obs_name: dict[int, str] = {}
    sum_name: dict[int, str] = {}

    for r in con.execute(
        "select id, project, created_at, title, memory_session_id from observations order by id"
    ):
        folder = base / proj_key(r["project"]) / r["created_at"][:7]
        obs_name[r["id"]] = note_name(r["created_at"][:10], r["id"], r["title"], folder)
        obs_by_session[r["memory_session_id"]].append(obs_name[r["id"]])
    for r in con.execute(
        "select id, project, created_at, request, memory_session_id from session_summaries order by id"
    ):
        folder = base / proj_key(r["project"]) / "sessions"
        sum_name[r["id"]] = note_name(
            r["created_at"][:10], r["id"], r["request"] or "session summary", folder
        )
        sums_by_session[r["memory_session_id"]].append(sum_name[r["id"]])

    for r in con.execute("select * from observations order by id"):
        key = proj_key(r["project"])
        w.write_record(
            base / key / r["created_at"][:7],
            obs_name[r["id"]],
            r["id"],
            render_observation(r, vault, sums_by_session.get(r["memory_session_id"], [])),
        )
        stats[key]["observations"] += 1
        months[key][r["created_at"][:7]] += 1
        types[key][r["type"]] += 1

    for r in con.execute("select * from session_summaries order by id"):
        key = proj_key(r["project"])
        w.write_record(
            base / key / "sessions",
            sum_name[r["id"]],
            r["id"],
            render_summary(r, obs_by_session.get(r["memory_session_id"], [])),
        )
        stats[key]["session_summaries"] += 1
        session_stems[key].append(sum_name[r["id"]])

    blocks: dict[str, dict[str, list[tuple[str, str]]]] = defaultdict(
        lambda: defaultdict(list)
    )
    for r in con.execute(
        "select p.*, s.project as sproject from user_prompts p "
        "left join sdk_sessions s on s.id = p.session_db_id order by p.created_at, p.id"
    ):
        key = proj_key(r["sproject"])
        head = f"### {r['created_at']} (id {r['id']}) prompt {r['prompt_number']}, session {(r['content_session_id'] or 'unknown')[:8]}"
        blocks[key]["prompts"].append(
            (r["created_at"], head + "\n\n" + quote(clean(r["prompt_text"])))
        )
        stats[key]["user_prompts"] += 1
    for r in con.execute("select * from work_state_entries order by created_at, id"):
        key = proj_key(r["project"])
        head = f"### {r['created_at']} (id {r['id']}) {clean(r['list_name'])}"
        blocks[key]["work-state"].append(
            (r["created_at"], head + "\n\n" + quote(render_work_fields(r["fields"])))
        )
        stats[key]["work_state_entries"] += 1
    for key, kinds in blocks.items():
        for name, items in kinds.items():
            write_chronological(w, base / key, key, name, name, items)

    write_indexes(w, base, stats, months, types, session_stems)
    return stats


def write_indexes(
    w: Writer,
    base: Path,
    stats: dict,
    months: dict,
    types: dict,
    session_stems: dict,
) -> None:
    today = _date.today().isoformat()
    for key, st in stats.items():
        lines = [
            frontmatter(
                {
                    "categories": [CATEGORY],
                    "source": "claude-mem",
                    "type": "index",
                    "project": key,
                    "created": Date(today),
                }
            ),
            f"# {key} index\n",
            "## Counts\n",
        ]
        lines += [
            f"- {n}: {st[n]}"
            for n in (
                "observations",
                "session_summaries",
                "user_prompts",
                "work_state_entries",
            )
        ]
        if types[key]:
            lines += ["", "## Observation types", ""]
            lines += [f"- {t}: {n}" for t, n in sorted(types[key].items())]
        if months[key]:
            lines += ["", "## Month folders", ""]
            lines += [
                f"- `{REL}/{key}/{m}/`: {n} observations"
                for m, n in sorted(months[key].items())
            ]
        lines += ["", "## Other notes", ""]
        if st["user_prompts"]:
            lines.append(f"- [[{REL}/{key}/prompts|prompts]]")
        if st["work_state_entries"]:
            lines.append(f"- [[{REL}/{key}/work-state|work-state]]")
        if session_stems[key]:
            lines += ["", f"## Sessions ({len(session_stems[key])})", ""]
            lines += [f"- [[{s}]]" for s in session_stems[key]]
        w.write(base / key / f"{key} index.md", "\n".join(lines) + "\n")

    top = [
        frontmatter(
            {
                "categories": [CATEGORY],
                "source": "claude-mem",
                "type": "index",
                "created": Date(today),
            }
        ),
        "# claude-mem index\n",
        "Imported claude-mem records, one folder per project.\n",
        "| project | observations | session summaries | user prompts | work state |",
        "|---|---|---|---|---|",
    ]
    tot: Counter[str] = Counter()
    for key in sorted(stats):
        st = stats[key]
        tot.update(st)
        top.append(
            f"| [[{key} index]] | {st['observations']} | {st['session_summaries']} | "
            f"{st['user_prompts']} | {st['work_state_entries']} |"
        )
    top.append(
        f"| total | {tot['observations']} | {tot['session_summaries']} | "
        f"{tot['user_prompts']} | {tot['work_state_entries']} |"
    )
    w.write(base / "claude-mem index.md", "\n".join(top) + "\n")


NOTE_ID = re.compile(r"^\d{4}-\d{2}-\d{2} (\d+) ")
BLOCK_ID = re.compile(r"^### \S+ \(id (\d+)\)", re.MULTILINE)
CHRONO_KIND = {"prompts": "user_prompts", "work-state": "work_state_entries"}


def vault_ids(vault: Path) -> dict[str, set[int]]:
    ids: dict[str, set[int]] = {k: set() for k in KINDS}
    root = vault / "References" / "claude-mem"
    if not root.exists():
        return ids
    for p in root.rglob("*.md"):
        m = NOTE_ID.match(p.name)
        if m:
            kind = "session_summaries" if p.parent.name == "sessions" else "observations"
            ids[kind].add(int(m[1]))
        elif p.stem.split(" ")[0] in CHRONO_KIND:
            kind = CHRONO_KIND[p.stem.split(" ")[0]]
            ids[kind].update(int(x) for x in BLOCK_ID.findall(p.read_text(encoding="utf-8")))
    return ids


def mem0_vault_stats(vault: Path) -> tuple[set[str], int]:
    ids: set[str] = set()
    with_meta = 0
    root = vault / "References" / "mem0"
    if not root.exists():
        return ids, with_meta
    for p in root.glob("*.md"):
        if p.name == "mem0 index.md":
            continue
        head = p.read_text(encoding="utf-8").split("\n---\n", 1)[0]
        m = re.search(r'^mem0_id: "([^"]+)"', head, re.MULTILINE)
        if m:
            ids.add(m[1])
        with_meta += bool(re.search(r"^metadata: ", head, re.MULTILINE))
    return ids, with_meta


def check_vault(vault: Path, con: sqlite3.Connection, mem0: dict) -> list[str]:
    problems: list[str] = []
    found = vault_ids(vault)
    for kind in KINDS:
        want = {r[0] for r in con.execute(f"select id from {kind}")}
        if want != found[kind]:
            problems.append(
                f"{kind}: db {len(want)} vault {len(found[kind])} "
                f"missing {sorted(want - found[kind])[:5]} extra {sorted(found[kind] - want)[:5]}"
            )
    note_ids, note_meta = mem0_vault_stats(vault)
    want_ids = {r["id"] for r in mem0["data"]}
    if note_ids != want_ids:
        problems.append(f"mem0: records {len(want_ids)} notes {len(note_ids)}")
    want_meta = sum(1 for r in mem0["data"] if r.get("metadata"))
    if note_meta != want_meta:
        problems.append(f"mem0 metadata: records {want_meta} notes {note_meta}")
    return problems


def table_stats(
    con: sqlite3.Connection,
) -> tuple[dict[str, int], dict[str, int | None]]:
    counts: dict[str, int] = {}
    cutoff: dict[str, int | None] = {}
    for t in TABLES:
        counts[t], cutoff[t] = con.execute(f"select count(*), max(id) from {t}").fetchone()
    return counts, cutoff


def zip_mem0_stats(archive: Path) -> tuple[int, int]:
    with zipfile.ZipFile(archive) as z:
        data = json.loads(z.read("mem0-records.json").decode("utf-8"))["data"]
    return len(data), sum(1 for r in data if r.get("metadata"))


def zip_item_problems(archive: Path, items: list[dict]) -> list[str]:
    with zipfile.ZipFile(archive) as z:
        infos = [
            i
            for i in z.infolist()
            if i.filename.startswith(FILES_PREFIX) and not i.is_dir()
        ]
    problems = []
    for it in items:
        base = FILES_PREFIX + it["item"]
        mine = [
            i
            for i in infos
            if i.filename == base or i.filename.startswith(base + "/")
        ]
        size = sum(i.file_size for i in mine)
        if (len(mine), size) != (it["files"], it["bytes"]):
            problems.append(
                f"{it['item']}: zip {len(mine)} files {size} bytes, manifest {it['files']} files {it['bytes']} bytes"
            )
    return problems


def restore_test(archive: Path) -> dict[str, object]:
    with tempfile.TemporaryDirectory(prefix="sb-restore-") as td, zipfile.ZipFile(
        archive
    ) as z:
        if z.testzip() is not None:
            raise SystemExit("restore test: zip CRC error")
        z.extractall(td)
        con = sqlite3.connect(Path(td) / "claude-mem.db")
        try:
            quick = con.execute("pragma quick_check").fetchone()[0]
            counts, cutoff = table_stats(con)
        finally:
            con.close()
        manifest = json.loads((Path(td) / "manifest.json").read_text(encoding="utf-8"))
    records, with_meta = zip_mem0_stats(archive)
    if (
        quick != "ok"
        or counts != manifest["db_counts"]
        or records != manifest["mem0_records"]
    ):
        raise SystemExit(f"restore test FAILED: quick_check={quick} counts={counts}")
    bad = zip_item_problems(archive, manifest.get("claude_mem_files", []))
    if bad:
        raise SystemExit(f"restore test FAILED: claude-mem files differ: {bad}")
    return {
        "quick_check": quick,
        "counts": counts,
        "cutoff_max_id": cutoff,
        "mem0_records": records,
        "mem0_with_metadata": with_meta,
        "files_checked": len(manifest.get("claude_mem_files", [])),
    }


def write_readme(archive: Path, sha: str, manifest: dict, restore: dict) -> None:
    lines = [
        f"{archive.name}: final brain-swap archive (raw, NOT redacted; keep offline).",
        f"created (UTC): {manifest['created_utc']}",
        f"sha256: {sha}",
        "",
        "Row counts per table at snapshot (cutoff max id in brackets):",
        *(
            f"- {t}: {manifest['db_counts'][t]} (max id {manifest['cutoff_max_id'][t]})"
            for t in TABLES
        ),
        f"- mem0 records: {manifest['mem0_records']}, with metadata: {manifest['mem0_with_metadata']}",
        "",
        f"Restore test passed: quick_check={restore['quick_check']}, {restore['mem0_records']} mem0 records, {restore['files_checked']} file items.",
        "This README and archive are read-only on purpose. The importer refuses to overwrite them.",
    ]
    p = readme_path(archive)
    p.write_text("\n".join(lines) + "\n", encoding="utf-8")
    os.chmod(p, stat.S_IREAD)


def verify_live(archive: Path, db_dir: Path) -> list[str]:
    problems: list[str] = []
    try:
        with zipfile.ZipFile(archive) as z:
            manifest = json.loads(z.read("manifest.json").decode("utf-8"))
            want_ids = {
                r["id"]
                for r in json.loads(z.read("mem0-records.json").decode("utf-8"))["data"]
            }
    except (OSError, KeyError, zipfile.BadZipFile, json.JSONDecodeError) as e:
        return [f"cannot read archive: {type(e).__name__}"]
    try:
        con = sqlite3.connect(
            f"{(db_dir / 'claude-mem.db').resolve().as_uri()}?mode=ro",
            uri=True,
            timeout=60,
        )
        try:
            _, live = table_stats(con)
        finally:
            con.close()
        for t in TABLES:
            if live[t] != manifest["cutoff_max_id"][t]:
                problems.append(
                    f"{t}: live max id {live[t]} != cutoff {manifest['cutoff_max_id'][t]}"
                )
    except sqlite3.Error as e:
        problems.append(f"live db unreadable: {type(e).__name__}")
    try:
        listing = _mem0(["list", "-o", "json"])
        got_ids = {r["id"] for r in listing["data"]}
        if listing.get("count") != len(listing["data"]):
            problems.append(
                f"mem0: listing count {listing.get('count')} != {len(listing['data'])}"
            )
        if len(got_ids) != manifest["mem0_records"]:
            problems.append(
                f"mem0: live {len(got_ids)} != archive {manifest['mem0_records']}"
            )
        if got_ids != want_ids:
            problems.append(
                f"mem0: ids differ, missing {len(want_ids - got_ids)} extra {len(got_ids - want_ids)}"
            )
    except (
        SystemExit,
        json.JSONDecodeError,
        KeyError,
        subprocess.SubprocessError,
        OSError,
    ) as e:
        problems.append(
            f"mem0 list failed: {e if isinstance(e, SystemExit) else type(e).__name__}"
        )
    return problems


def build_backup_manifest(
    manifest: dict[str, object],
    archive_info: dict[str, object] | None,
    write_stats: dict[str, int],
    redactions: dict[str, int],
    dry_run: bool = False,
) -> dict[str, object]:
    return {
        "schema_version": 1,
        "tool": "shadibrain-migrate",
        "dry_run": dry_run,
        "created_utc": manifest["created_utc"],
        "db_counts": manifest["db_counts"],
        "cutoff_max_id": manifest["cutoff_max_id"],
        "mem0_records": manifest["mem0_records"],
        "mem0_with_metadata": manifest["mem0_with_metadata"],
        "claude_mem_files": manifest["claude_mem_files"],
        "claude_mem_excluded": manifest["claude_mem_excluded"],
        "write_stats": write_stats,
        "redactions": redactions,
        "archive": archive_info,
    }


def write_backup_manifest(payload: dict[str, object], out_path: Path) -> Path:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    part = out_path.with_name(out_path.name + ".part")
    part.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    os.replace(part, out_path)
    return out_path


def default_archive_path(final: bool) -> Path:
    base = Path(
        os.environ.get("SHADIBRAIN_HOME")
        or (Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude") / "shadibrain")
    )
    name = "raw-archive-final.zip" if final else "raw-archive.zip"
    return base / "backups" / "brain-swap" / name


def main(argv: list[str] | None = None) -> int:
    home = Path.home()
    env_vault = os.environ.get("SHADIBRAIN_VAULT", "").strip()
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument(
        "--vault",
        type=Path,
        default=Path(env_vault) if env_vault else None,
        help="Target Markdown/Obsidian vault directory (or set SHADIBRAIN_VAULT)",
    )
    ap.add_argument("--db-dir", type=Path, default=home / ".claude-mem")
    ap.add_argument("--archive", type=Path, default=None)
    ap.add_argument("--mem0-json", type=Path, default=None)
    ap.add_argument("--mem0-from-archive", type=Path, default=None)
    ap.add_argument(
        "--user-id",
        default=os.environ.get("MEM0_USER_ID", "default"),
        help="mem0 user id when fetching live records",
    )
    ap.add_argument(
        "--dry-run",
        action="store_true",
        help="Preview file changes and manifest without writing",
    )
    ap.add_argument(
        "--manifest-out",
        type=Path,
        default=None,
        help="Write backup-manifest JSON to this path",
    )
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--final", action="store_true")
    ap.add_argument("--keep-temp", action="store_true")
    ap.add_argument("--verify-live", action="store_true")
    args = ap.parse_args(argv)

    REDACTION_COUNTS.clear()
    if args.archive is None:
        args.archive = default_archive_path(args.final)

    if args.verify_live:
        problems = verify_live(args.archive, args.db_dir)
        print(
            json.dumps(
                {
                    "verify_live": "FAILED" if problems else "ok",
                    "archive": str(args.archive),
                    **({"problems": problems} if problems else {}),
                },
                indent=2,
            )
        )
        return 1 if problems else 0

    if args.vault is None:
        raise SystemExit("vault directory required: pass --vault DIR or set SHADIBRAIN_VAULT")
    if args.mem0_json and args.mem0_from_archive:
        raise SystemExit("use only one of --mem0-json and --mem0-from-archive")

    if not args.dry_run:
        check_archive_target(args.archive, args.force)
    if args.mem0_from_archive:
        with zipfile.ZipFile(args.mem0_from_archive) as z:
            if "mem0-records.json" not in z.namelist():
                raise SystemExit(f"no mem0-records.json in {args.mem0_from_archive}")

    snap = snapshot(args.db_dir)
    work = Path(tempfile.mkdtemp(prefix="sb-migrate-work-"))
    con = None
    try:
        if args.mem0_from_archive:
            with zipfile.ZipFile(args.mem0_from_archive) as z:
                for name in MEM0_FILES:
                    if name in z.namelist():
                        (work / name).write_bytes(z.read(name))
            args.mem0_json = work / "mem0-records.json"
        if args.mem0_json:
            mem0 = json.loads(args.mem0_json.read_text(encoding="utf-8"))
            if mem0.get("count") != len(mem0["data"]):
                raise SystemExit("mem0 json: count != len(data)")
            if args.mem0_json != work / "mem0-records.json":
                shutil.copy2(args.mem0_json, work / "mem0-records.json")
        else:
            mem0 = fetch_mem0(work, args.user_id)

        con = sqlite3.connect(snap / "claude-mem.db")
        db_counts, cutoff = table_stats(con)
        items = extra_items(args.db_dir)
        manifest = {
            "created_utc": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "db_counts": db_counts,
            "cutoff_max_id": cutoff,
            "mem0_records": len(mem0["data"]),
            "mem0_with_metadata": sum(1 for r in mem0["data"] if r.get("metadata")),
            "claude_mem_files": [item_stats(i) for i in items],
            "claude_mem_excluded": sorted(EXCLUDE_TOP),
        }

        if args.dry_run:
            w = Writer(dry_run=True)
            import_claude_mem(w, con, args.vault)
            stems = import_mem0(w, mem0, args.vault, args.user_id)
            con.close()
            con = None
            redactions = {k: v for k, v in REDACTION_COUNTS.items() if v}
            backup_manifest = build_backup_manifest(
                manifest,
                {"path": str(args.archive), "bytes": 0, "sha256": None, "planned": True},
                dict(w.stats),
                redactions,
                dry_run=True,
            )
            if args.manifest_out:
                write_backup_manifest(backup_manifest, args.manifest_out)
            report: dict[str, object] = {
                "dry_run": True,
                "db_counts": db_counts,
                "cutoff_max_id": cutoff,
                "mem0_count": len(mem0["data"]),
                "mem0_notes": len(stems),
                "write_stats": dict(w.stats),
                "diff_preview": w.diff_preview,
                "redactions": redactions,
                "manifest": backup_manifest,
            }
            if args.manifest_out:
                report["manifest_out"] = str(args.manifest_out)
            print(json.dumps(report, indent=2))
            return 0

        (work / "manifest.json").write_text(
            json.dumps(manifest, indent=2), encoding="utf-8"
        )
        extras = [
            work / n for n in (*MEM0_FILES, "manifest.json") if (work / n).exists()
        ]
        size, sha = build_archive(snap, extras, args.archive, args.force, items)
        w = Writer(dry_run=False)
        import_claude_mem(w, con, args.vault)
        stems = import_mem0(w, mem0, args.vault, args.user_id)
        problems = check_vault(args.vault, con, mem0)
        con.close()
        con = None

        _, z_meta = zip_mem0_stats(args.archive)
        _, note_meta = mem0_vault_stats(args.vault)
        if z_meta != manifest["mem0_with_metadata"]:
            problems.append(
                f"mem0 metadata in zip {z_meta} != {manifest['mem0_with_metadata']}"
            )
        redactions = {k: v for k, v in REDACTION_COUNTS.items() if v}
        archive_info: dict[str, object] = {
            "path": str(args.archive),
            "bytes": size,
            "sha256": sha,
        }
        backup_manifest = build_backup_manifest(
            manifest, archive_info, dict(w.stats), redactions, dry_run=False
        )
        if args.manifest_out:
            write_backup_manifest(backup_manifest, args.manifest_out)

        report = {
            "dry_run": False,
            "db_counts": db_counts,
            "cutoff_max_id": cutoff,
            "mem0_count": len(mem0["data"]),
            "mem0_notes": len(stems),
            "mem0_metadata": {
                "records": len(mem0["data"]),
                "with_metadata": manifest["mem0_with_metadata"],
                "vault_notes_with_metadata": note_meta,
                "zip_with_metadata": z_meta,
            },
            "write_stats": dict(w.stats),
            "redactions": redactions,
            "archive": archive_info,
        }
        if args.manifest_out:
            report["manifest_out"] = str(args.manifest_out)
        if problems:
            report["problems"] = problems
            print(json.dumps(report, indent=2))
            return 1
        if args.final:
            report["restore_test"] = restore_test(args.archive)
            os.chmod(args.archive, stat.S_IREAD)
            write_readme(args.archive, sha, manifest, report["restore_test"])  # type: ignore[arg-type]
        print(json.dumps(report, indent=2))
    finally:
        if con is not None:
            con.close()
        if not args.keep_temp:
            shutil.rmtree(snap, ignore_errors=True)
            shutil.rmtree(work, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
