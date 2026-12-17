#!/usr/bin/env python3
"""ShadiBrain Booster: Compact Worker-Brief Compiler (<8k char cap, 0 tokens).

Compiles raw task briefs into a dense, deterministic <worker-ir> packet:
  - Emits canonical Goal Block sections (Objective, Done when, Never touch, Stop if).
  - Embeds local AST blast radius (targets, 1-hop callers, git co-change, impacted tests).
  - Extracts exact line-ranged symbol headers for mentioned files instead of full file dumps.
  - Strips redundant cached-prefix boilerplate and masks detected secret spans.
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
MAX_TASK_ID_CHARS = 64
CLOSING_TAG = "</worker-ir>"

REQUIRED_SECTIONS = ("Objective", "Done when", "Never touch", "Stop if")
OPTIONAL_SECTIONS = ("Targets", "1-hop callers", "Co-change coupling", "Symbol map", "Fast test")
CANONICAL_ORDER = (*REQUIRED_SECTIONS, *OPTIONAL_SECTIONS)
CANONICAL_LOOKUP = {name.lower(): name for name in CANONICAL_ORDER}
SECTION_HEADER_RE = re.compile(
    r"^\s*(Objective|Done when|Never touch|Stop if|Targets|1-hop callers|Co-change coupling|Symbol map|Fast test)\s*:(.*)$",
    re.IGNORECASE,
)
PLACEHOLDER_VALUES = frozenset({"tbd", "todo", "none", "n/a", "na", "...", "-", "placeholder", "fixme"})
MIN_CLAUSE_LEN = 6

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

PRIVATE_KEY_BLOCK_RE = re.compile(
    r"-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----(?:(?!-----BEGIN )[\s\S])*?-----END \1PRIVATE KEY-----"
)
PRIVATE_KEY_LINE_RE = re.compile(
    r"-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----.*?(?:-----END \1PRIVATE KEY-----|$)"
)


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


def _mask_secrets_line(line: str) -> str:
    masked = line
    for rule_name, pat in precommit.DLP_RULES:
        if rule_name == "private_key":
            masked = PRIVATE_KEY_LINE_RE.sub("[REDACTED private_key]", masked)
        else:
            masked = pat.sub(f"[REDACTED {rule_name}]", masked)

    def _replace_assign(m: re.Match[str]) -> str:
        val = m.group(1)
        if val.startswith(("${", "$", "process.env", "os.environ")) or precommit._shannon_entropy(val) < 3.5:
            return m.group(0)
        start, end = m.span(1)
        base = m.start(0)
        return m.group(0)[: start - base] + "[REDACTED high_entropy_secret]" + m.group(0)[end - base :]

    return precommit.SECRET_ASSIGN_RE.sub(_replace_assign, masked)


def _mask_secrets(text: str) -> str:
    redacted = PRIVATE_KEY_BLOCK_RE.sub("[REDACTED private_key]", text)
    return "\n".join(_mask_secrets_line(line) for line in redacted.splitlines())


def _safe_task_id(task_id: str, limit: int = MAX_TASK_ID_CHARS) -> str:
    raw = re.sub(r"\s+", " ", _mask_secrets(str(task_id or "").strip()))
    escaped = html.escape(raw, quote=True)
    if len(escaped) <= limit:
        return escaped
    out: list[str] = []
    total = 0
    for ch in raw:
        part = html.escape(ch, quote=True)
        if total + len(part) > limit:
            break
        out.append(part)
        total += len(part)
    return "".join(out)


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


def _truncate_clause(text: str, limit: int) -> tuple[str, bool]:
    if len(text) <= limit:
        return text, False
    if limit <= 3:
        return text[:limit], True
    return text[: limit - 3].rstrip() + "...", True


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

    contract_pairs = [
        ("Done when: ", done_when),
        ("Never touch: ", never_touch),
        ("Stop if: ", stop_if),
    ]
    contract_lines = [f"{prefix}{val}" for prefix, val in contract_pairs]
    fixed_overhead = len(header) + 1 + sum(len(l) + 1 for l in contract_lines) + len(CLOSING_TAG)
    obj_prefix = "Objective: "
    avail_for_obj = cap - fixed_overhead - len(obj_prefix) - 1

    if avail_for_obj < 16:
        framing = (
            len(header)
            + 1
            + len(obj_prefix)
            + 1
            + sum(len(prefix) + 1 for prefix, _ in contract_pairs)
            + len(CLOSING_TAG)
        )
        per_clause_budget = max(MIN_CLAUSE_LEN + 3, (cap - framing - 16) // 3)
        clause_cap = min(max(MIN_CLAUSE_LEN + 3, cap // 5), per_clause_budget)
        capped_lines: list[str] = []
        for prefix, val in contract_pairs:
            capped_val, was_cut = _truncate_clause(val, clause_cap)
            if was_cut:
                truncated = True
            capped_lines.append(f"{prefix}{capped_val}")
        contract_lines = capped_lines
        fixed_overhead = len(header) + 1 + sum(len(l) + 1 for l in contract_lines) + len(CLOSING_TAG)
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


def parse_brief_sections(brief_text: str) -> list[tuple[str, str]]:
    """Parse canonical worker-ir sections in appearance order."""
    sections: list[tuple[str, list[str]]] = []
    for raw_line in (brief_text or "").splitlines():
        stripped = raw_line.strip()
        if stripped.startswith("<worker-ir") or stripped == CLOSING_TAG:
            continue
        m = SECTION_HEADER_RE.match(raw_line)
        if m:
            canon = CANONICAL_LOOKUP[m.group(1).lower()]
            first = m.group(2).strip()
            sections.append((canon, [first] if first else []))
        elif sections and stripped:
            sections[-1][1].append(raw_line.rstrip())
    return [(name, "\n".join(lines).strip()) for name, lines in sections]


def _coerce_brief_text(brief: str | dict[str, Any]) -> tuple[str | None, list[str]]:
    if isinstance(brief, str):
        return brief, []
    if isinstance(brief, dict):
        if isinstance(brief.get("compiled"), str):
            return brief["compiled"], []
        lines = ["<worker-ir>"]
        mapping = (
            ("Objective", brief.get("objective") or brief.get("Objective")),
            ("Done when", brief.get("doneWhen") or brief.get("done_when") or brief.get("Done when")),
            ("Never touch", brief.get("neverTouch") or brief.get("never_touch") or brief.get("Never touch")),
            ("Stop if", brief.get("stopIf") or brief.get("stop_if") or brief.get("Stop if")),
        )
        for label, val in mapping:
            if isinstance(val, str) and val.strip():
                lines.append(f"{label}: {val.strip()}")
        lines.append(CLOSING_TAG)
        return "\n".join(lines), []
    return None, ["brief input must be a string or dict"]


def validate_brief_schema(
    brief: str | dict[str, Any],
    max_chars: int = HARD_MAX_CHARS,
) -> dict[str, Any]:
    """Validate Done-when, Never-touch, Stop-if clauses, section ordering, and char cap."""
    cap = _clamp_max_chars(max_chars)
    text, init_errors = _coerce_brief_text(brief)
    errors = list(init_errors)
    warnings: list[str] = []
    if text is None:
        return {
            "valid": False,
            "errors": errors,
            "warnings": warnings,
            "sections": [],
            "clauses": {},
            "chars": 0,
            "maxChars": cap,
        }

    if len(text) > cap:
        errors.append(f"brief length {len(text)} exceeds max cap {cap}")
    if len(text) >= 8000:
        errors.append(f"brief length {len(text)} violates hard <8000 char cap")

    stripped = text.strip()
    if "<worker-ir" in stripped and not stripped.endswith(CLOSING_TAG):
        errors.append(f"missing closing {CLOSING_TAG} tag")

    parsed = parse_brief_sections(text)
    found_names = [name for name, _ in parsed]
    seen_map: dict[str, str] = {}
    last_order_idx = -1
    order_error_logged = False

    for name, body in parsed:
        if name in seen_map:
            errors.append(f"duplicate section: {name}")
        else:
            seen_map[name] = body
        order_idx = CANONICAL_ORDER.index(name)
        if order_idx < last_order_idx and not order_error_logged:
            errors.append(f"out-of-order section: {name} must follow canonical order")
            order_error_logged = True
        last_order_idx = max(last_order_idx, order_idx)

    for req in REQUIRED_SECTIONS:
        val = seen_map.get(req, "").strip()
        if req not in seen_map or not val:
            errors.append(f"missing required clause: {req}")
        elif val.lower().rstrip(".") in PLACEHOLDER_VALUES:
            errors.append(f"placeholder value not allowed for {req}: {val!r}")
        elif len(val) < MIN_CLAUSE_LEN:
            errors.append(f"clause too short for {req} (<{MIN_CLAUSE_LEN} chars): {val!r}")

    contract_vals = [seen_map.get(k, "").strip().lower() for k in ("Done when", "Never touch", "Stop if")]
    non_empty_contract = [v for v in contract_vals if v]
    if len(non_empty_contract) != len(set(non_empty_contract)):
        errors.append("Done when, Never touch, and Stop if clauses must be distinct")

    if "\u2014" in text:
        warnings.append("brief contains U+2014 em dash")

    targets_body = seen_map.get("Targets", "")
    never_body = seen_map.get("Never touch", "")
    if targets_body and never_body and "outside" not in never_body.lower():
        for tgt in [t.strip() for t in targets_body.split(",") if t.strip()]:
            if tgt in never_body:
                warnings.append(f"target {tgt} appears inside Never touch clause")

    return {
        "valid": len(errors) == 0,
        "errors": errors,
        "warnings": warnings,
        "sections": found_names,
        "clauses": {
            "objective": seen_map.get("Objective", ""),
            "doneWhen": seen_map.get("Done when", ""),
            "neverTouch": seen_map.get("Never touch", ""),
            "stopIf": seen_map.get("Stop if", ""),
        },
        "chars": len(text),
        "maxChars": cap,
    }


def _load_brief_file(path: Path) -> tuple[str | dict[str, Any] | None, str]:
    try:
        raw = path.read_text(encoding="utf-8-sig")
    except OSError as exc:
        return None, f"cannot read brief file {path}: {exc}"
    if path.suffix.lower() == ".json":
        try:
            data = json.loads(raw)
        except ValueError as exc:
            return None, f"corrupt JSON in brief file {path}: {exc}"
        if not isinstance(data, dict):
            return None, f"invalid JSON brief schema in {path}: expected object"
        return data, ""
    return raw, ""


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

    resolved_done = _mask_secrets(resolved_done)
    resolved_never = _mask_secrets(resolved_never)
    resolved_stop = _mask_secrets(resolved_stop)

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

    safe_id = _safe_task_id(task_id)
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

    validation = validate_brief_schema(compiled, max_chars=cap)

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
        "validation": validation,
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="ShadiBrain Compact Worker-Brief Compiler (<8k char cap)")
    ap.add_argument("--brief", default="", help="Raw task brief")
    ap.add_argument("--validate", default="", help="Validate an existing brief text or JSON file")
    ap.add_argument("--cwd", default=".")
    ap.add_argument("--task-id", default="")
    ap.add_argument("--max-chars", type=int, default=DEFAULT_MAX_CHARS)
    ap.add_argument("--token-budget", type=int, default=0)
    ap.add_argument("--done-when", default="", help="Override Done when clause")
    ap.add_argument("--never-touch", default="", help="Override Never touch clause")
    ap.add_argument("--stop-if", default="", help="Override Stop if clause")
    ap.add_argument("--strict", action="store_true", help="Exit 2 if schema validation fails")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)

    if args.validate:
        payload, err = _load_brief_file(Path(args.validate).expanduser())
        if err:
            sys.stderr.write(f"shadibrain brief: {err}\n")
            if args.json:
                print(json.dumps({"valid": False, "errors": [err], "warnings": []}, indent=2))
            return 2
        rep = validate_brief_schema(payload, max_chars=args.max_chars)
        if args.json:
            print(json.dumps(rep, indent=2))
        else:
            status = "VALID" if rep["valid"] else "INVALID"
            print(f"{status} ({rep['chars']}/{rep['maxChars']} chars, sections={', '.join(rep['sections'])})")
            for e in rep["errors"]:
                print(f"  error: {e}")
            for w in rep["warnings"]:
                print(f"  warn: {w}")
        return 0 if rep["valid"] else 2

    if not args.brief.strip():
        sys.stderr.write("shadibrain brief: --brief or --validate is required.\n")
        return 2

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
    if args.strict and not res["validation"]["valid"]:
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
