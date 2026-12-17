#!/usr/bin/env python3
"""ShadiBrain Booster: Compact Worker-Brief Compiler (<8k char cap, 0 tokens).

Compiles raw task briefs into a dense, deterministic <worker-ir> packet:
  - Emits canonical Goal Block sections (Objective, Done when, Never touch, Stop if).
  - Embeds local AST blast radius (targets, 1-hop callers, git co-change, impacted tests).
  - Extracts exact line-ranged symbol headers for mentioned files instead of full file dumps.
  - Strips redundant cached-prefix boilerplate and masks detected secret lines.
  - Strictly enforces char budgets (default 1,800 chars, hard ceiling 7,999 chars < 8k)
    by trimming optional enrichment sections before ever cutting core contract fields.
"""

from __future__ import annotations

import argparse
import ast
import html
import json
import re
import sys
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import sb_blast_radius as blast_radius
import sb_git_precommit as precommit

DEFAULT_MAX_CHARS = 1800
HARD_MAX_CHARS = 7999
MIN_MAX_CHARS = 240
CLOSING_TAG = "</worker-ir>"

PATH_TOKEN_RE = re.compile(
    r"(?:[A-Za-z0-9_.-]+[\\/])+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,6}"
    r"|\b[A-Za-z0-9_-]+\.(?:py|js|mjs|cjs|ts|tsx|jsx|rs|go|json|md)\b"
)
JS_SYM_RE = re.compile(
    r"^\s*(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const\s+\w+\s*=\s*\(|pub\s+fn|fn|func)\s+([A-Za-z_][A-Za-z0-9_]*)"
)

CACHED_PREFIX_NOISE = [
    re.compile(r"(?i)\bdo not use em[- ]?dashes?\b[^.\n]*\.?"),
    re.compile(r"(?i)\bmake sure to cite file:line\b[^.\n]*\.?"),
    re.compile(r"(?i)\binclude verified: and next: in your report\b[^.\n]*\.?"),
    re.compile(r"(?i)\bplease be concise and accurate\b[^.\n]*\.?"),
]


def _clamp_max_chars(max_chars: int) -> int:
    try:
        val = int(max_chars)
    except (TypeError, ValueError):
        return DEFAULT_MAX_CHARS
    if val > HARD_MAX_CHARS:
        sys.stderr.write(f"shadibrain brief: max_chars {val} exceeds hard cap {HARD_MAX_CHARS}; clamped.\n")
        return HARD_MAX_CHARS
    if val < MIN_MAX_CHARS:
        return MIN_MAX_CHARS
    return val


def _mask_secrets(text: str) -> str:
    lines = text.splitlines()
    for i, line in enumerate(lines):
        hits = precommit.scan_dlp_line(line)
        if hits:
            lines[i] = f"[REDACTED {hits[0]['rule']}]"
    return "\n".join(lines)


def _extract_symbol_ranges(path: Path, max_items: int = 6) -> list[str]:
    try:
        if not path.is_file() or path.stat().st_size > 256_000:
            return []
        text = path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return []

    out: list[str] = []
    if path.suffix.lower() == ".py":
        try:
            tree = ast.parse(text)
            for node in tree.body:
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                    end = getattr(node, "end_lineno", node.lineno)
                    kind = "cls" if isinstance(node, ast.ClassDef) else "fn"
                    out.append(f"{kind} {node.name} (L{node.lineno}-{end})")
                    if len(out) >= max_items:
                        break
            return out
        except SyntaxError:
            out.clear()

    for idx, line in enumerate(text.splitlines(), 1):
        m = JS_SYM_RE.match(line)
        if m:
            out.append(f"{m.group(1)} (L{idx})")
            if len(out) >= max_items:
                break
    return out


def _dedupe_cached_boilerplate(raw_brief: str) -> tuple[str, int]:
    cleaned = _mask_secrets((raw_brief or "").strip())
    removed = 0
    for pat in CACHED_PREFIX_NOISE:
        cleaned, n = pat.subn("", cleaned)
        removed += n
    cleaned = re.sub(r"[ \t]{2,}", " ", cleaned)
    cleaned = re.sub(r"\n{3,}", "\n\n", cleaned).strip()
    return cleaned, removed


def _extract_mentioned_files(text: str, root: Path) -> list[str]:
    mentioned: list[str] = []
    seen: set[str] = set()
    for m in PATH_TOKEN_RE.finditer(text):
        raw = m.group(0).replace("\\", "/")
        cand = (root / raw).resolve()
        if cand.is_file():
            try:
                rel = cand.relative_to(root).as_posix()
                if rel not in seen:
                    seen.add(rel)
                    mentioned.append(rel)
            except ValueError:
                continue
    return mentioned


def _infer_test_cmd(impacted_tests: list[str]) -> str:
    if not impacted_tests:
        return ""
    py_tests = [t for t in impacted_tests if t.endswith(".py")][:4]
    js_tests = [t for t in impacted_tests if t.endswith((".js", ".mjs", ".cjs", ".ts"))][:4]
    if py_tests and not js_tests:
        return f"python -m unittest {' '.join(py_tests)}"
    if js_tests and not py_tests:
        return f"node --test {' '.join(js_tests)}"
    if py_tests:
        return f"python -m unittest {' '.join(py_tests)}"
    return ""


def _assemble_within_budget(
    header: str,
    objective: str,
    done_when: str,
    never_touch: str,
    stop_if: str,
    optional_sections: list[tuple[str, str]],
    cap: int,
) -> tuple[str, bool, list[str]]:
    """Build <worker-ir> strictly within cap while preserving section ordering."""
    truncated = False
    included_sections = ["Objective", "Done when", "Never touch", "Stop if"]

    contract_lines = [
        f"Done when: {done_when}",
        f"Never touch: {never_touch}",
        f"Stop if: {stop_if}",
    ]
    fixed_overhead = len(header) + 1 + sum(len(l) + 1 for l in contract_lines) + len(CLOSING_TAG)
    obj_prefix = "Objective: "
    avail_for_obj = cap - fixed_overhead - len(obj_prefix) - 1

    obj_text = objective
    if avail_for_obj < 16:
        # Extreme tiny budget: keep contract intact as much as possible, then hard cap
        obj_text = objective[: max(8, avail_for_obj)].rstrip()
        if len(obj_text) < len(objective):
            truncated = True
    elif len(obj_text) > avail_for_obj:
        obj_text = obj_text[: max(4, avail_for_obj - 3)].rstrip() + "..."
        truncated = True

    parts = [header, f"{obj_prefix}{obj_text}", *contract_lines]
    cur_len = sum(len(p) + 1 for p in parts) + len(CLOSING_TAG)

    for sec_name, sec_body in optional_sections:
        needed = len(sec_body) + 1
        if cur_len + needed <= cap:
            parts.append(sec_body)
            cur_len += needed
            included_sections.append(sec_name)
        else:
            remaining = cap - cur_len - 1
            if remaining >= 28:
                trimmed = sec_body[: remaining - 3].rstrip() + "..."
                parts.append(trimmed)
                cur_len += len(trimmed) + 1
                included_sections.append(sec_name)
            truncated = True
            break

    parts.append(CLOSING_TAG)
    compiled = "\n".join(parts)

    if len(compiled) > cap:
        tail = f"\n...{CLOSING_TAG}"
        keep = max(0, cap - len(tail))
        compiled = compiled[:keep].rstrip() + tail
        if len(compiled) > cap:
            compiled = compiled[:cap]
        truncated = True

    return compiled, truncated, included_sections


def compile_brief(
    raw_brief: str,
    cwd: Path,
    task_id: str = "",
    max_chars: int = DEFAULT_MAX_CHARS,
    token_budget: int = 0,
    done_when: str = "",
    never_touch: str = "",
    stop_if: str = "",
) -> dict[str, Any]:
    root = cwd.resolve()
    cap = _clamp_max_chars(max_chars)
    deduped, boilerplate_stripped = _dedupe_cached_boilerplate(raw_brief)
    mentioned = _extract_mentioned_files(deduped, root)

    blast = blast_radius.compute_blast(root, mentioned)
    targets = blast["targets"]
    hop1 = blast["hop1"][:8]
    hop2 = blast["hop2"][:8]
    impacted_tests = blast["impactedTests"][:6]
    test_cmd = _infer_test_cmd(impacted_tests)
    blast_score = len(targets) + len(hop1) + len(hop2)

    if done_when.strip():
        resolved_done = done_when.strip()
    else:
        resolved_done = f"minimal tests pass (`{test_cmd}`)" if test_cmd else "syntax and verification commands pass"
        resolved_done += "; `shadibrain boost sandbox slop` returns VERDICT: pass"

    if never_touch.strip():
        resolved_never = never_touch.strip()
    else:
        allowed_scope = targets + hop1 + impacted_tests
        resolved_never = (
            f"files outside [{', '.join(allowed_scope[:8])}] unless contract drift requires it"
            if allowed_scope
            else "unrelated modules, lockfiles, or secrets"
        )

    if stop_if.strip():
        resolved_stop = stop_if.strip()
    else:
        resolved_stop = "3 identical failures (loop breaker), missing external secret/spec, or scope doubles"
        if token_budget > 0:
            resolved_stop += f" or >{int(token_budget)} tokens"

    sym_lines: list[str] = []
    for rel in (mentioned or targets)[:5]:
        ranges = _extract_symbol_ranges(root / rel, max_items=6)
        if ranges:
            sym_lines.append(f"  {rel}: " + ", ".join(ranges))

    cochange_items = sorted((blast.get("temporalCoupling") or {}).items(), key=lambda kv: (-kv[1], kv[0]))[:4]
    cochange_lines = [f"  {fname} ({int(prob * 100)}%)" for fname, prob in cochange_items]

    optional_sections: list[tuple[str, str]] = []
    if targets:
        optional_sections.append(("Targets", "Targets: " + ", ".join(targets[:8])))
    if hop1:
        optional_sections.append(("1-hop callers", "1-hop callers: " + ", ".join(hop1[:8])))
    if cochange_lines:
        optional_sections.append(("Co-change coupling", "Co-change coupling:\n" + "\n".join(cochange_lines)))
    if sym_lines:
        optional_sections.append(("Symbol map", "Symbol map:\n" + "\n".join(sym_lines)))
    if test_cmd:
        optional_sections.append(("Fast test", f"Fast test: {test_cmd}"))

    safe_id = html.escape(str(task_id or "").strip(), quote=True)
    header = f'<worker-ir id="{safe_id}">' if safe_id else "<worker-ir>"

    compiled, truncated, included_sections = _assemble_within_budget(
        header=header,
        objective=deduped,
        done_when=resolved_done,
        never_touch=resolved_never,
        stop_if=resolved_stop,
        optional_sections=optional_sections,
        cap=cap,
    )

    return {
        "compiled": compiled,
        "chars": len(compiled),
        "maxChars": cap,
        "truncated": truncated,
        "sections": included_sections,
        "rawChars": len(raw_brief or ""),
        "boilerplateStripped": boilerplate_stripped,
        "targets": targets,
        "minimalTestCmd": test_cmd,
        "blastScore": blast_score,
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="ShadiBrain Compact Worker-Brief Compiler (<8k char cap)")
    ap.add_argument("--brief", required=True, help="Raw task brief")
    ap.add_argument("--cwd", default=".")
    ap.add_argument("--task-id", default="")
    ap.add_argument("--max-chars", type=int, default=DEFAULT_MAX_CHARS)
    ap.add_argument("--token-budget", type=int, default=0)
    ap.add_argument("--done-when", default="", help="Override Done when clause")
    ap.add_argument("--never-touch", default="", help="Override Never touch clause")
    ap.add_argument("--stop-if", default="", help="Override Stop if clause")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)

    res = compile_brief(
        args.brief,
        Path(args.cwd),
        task_id=args.task_id,
        max_chars=args.max_chars,
        token_budget=args.token_budget,
        done_when=args.done_when,
        never_touch=args.never_touch,
        stop_if=args.stop_if,
    )
    if args.json:
        print(json.dumps(res, indent=2))
    else:
        print(res["compiled"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
