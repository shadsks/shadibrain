#!/usr/bin/env python3
"""ShadiBrain Booster: Provider-Agnostic Git Pre-Commit Zero-Token Gate.

Scans staged git changes (`git diff --cached`) in milliseconds with 0 LLM tokens:
  1. Secret DLP Scanner: blocks private keys, cloud/API tokens, JWTs, URL creds,
     and high-entropy credential assignments.
  2. Anti-Slop Scanner: blocks swallowed errors (empty catch blocks and bare
     except-pass handlers), weakened/deleted test assertions, and flags lint/type
     suppressions and stubs.
  3. AST Taint Tracer: detects untrusted user/env inputs flowing into dangerous
     execution, SQL, or DOM sinks across Python and JS/TS files.
  4. Contract Drift Check: warns when staged files introduce breaking public API
     changes against a saved contract-oracle snapshot.

Skip once: `git commit --no-verify` or `SHADIBRAIN_BOOSTERS=0`.
"""

from __future__ import annotations

import argparse
import ast
import fnmatch
import json
import math
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import sb_blast_radius as blast_radius
import sb_contract_oracle as contract_oracle

# ---------------------------------------------------------------- Secret DLP Patterns
DLP_RULES: list[tuple[str, re.Pattern[str]]] = [
    ("private_key", re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")),
    ("aws_access_key", re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b")),
    ("github_token", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b")),
    ("github_pat", re.compile(r"\bgithub_pat_[A-Za-z0-9_]{22,}\b")),
    ("stripe_key", re.compile(r"\bsk_(?:live|test)_[0-9A-Za-z]{16,}\b")),
    ("openai_api_key", re.compile(r"\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])")),
    ("slack_token", re.compile(r"\bxox[baprs]-[0-9A-Za-z-]{16,}(?![0-9A-Za-z-])")),
    ("google_api_key", re.compile(r"\bAIza[0-9A-Za-z_-]{30,}(?![A-Za-z0-9_-])")),
    ("google_oauth", re.compile(r"\bya29\.[0-9A-Za-z_-]{20,}(?![A-Za-z0-9_-])")),
    ("npm_token", re.compile(r"\bnpm_[A-Za-z0-9]{20,}\b")),
    ("jwt_token", re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])")),
    ("bearer_token", re.compile(r"Bearer\s+[A-Za-z0-9._~+/=-]{20,}")),
    ("url_credentials", re.compile(r"\b(?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis)://[^/\s:@]+:[^/\s@]{4,}@")),
]

SECRET_ASSIGN_RE = re.compile(
    r"""(?:api[_-]?key|secret|token|password|passwd|auth[_-]?key)\s*[:=]\s*['"]([A-Za-z0-9_+/=.-]{16,})['"]""",
    re.IGNORECASE,
)

# ---------------------------------------------------------------- Anti-Slop Patterns
SUPPRESS_RE = re.compile(r"(?:@ts-ignore|@ts-nocheck|#\s*type:\s*ignore|#\s*noqa\b|eslint-disable)", re.IGNORECASE)
STUB_RE = re.compile(r"\b(?:NotImplementedError|TODO\b|FIXME\b|XXX\b)|not\s+implemented", re.IGNORECASE)
ASSERT_RE = re.compile(r"\b(?:assert\w*|expect\s*\(|assertEqual|assertTrue|assertFalse|assertRaises)\b")
EMPTY_CATCH_RE = re.compile(r"catch\s*(?:\([^)]*\))?\s*\{\s*\}")
PY_SWALLOW_RE = re.compile(r"except(?:\s+[A-Za-z0-9_.,\s()]+)?:\s*(?:pass|\.\.\.)(?:\s*#.*)?\s*$")
PY_EXCEPT_HEAD_RE = re.compile(r"^except(?:\s+.*)?:\s*$")

# ---------------------------------------------------------------- Taint Patterns
PY_TAINT_SOURCES = {
    "input",
    "request",
    "req",
    "argv",
    "environ",
    "getenv",
    "form",
    "args",
    "headers",
    "cookies",
    "query_params",
}
PY_DANGEROUS_SINKS = {
    "eval",
    "exec",
    "system",
    "popen",
    "execute",
    "executemany",
    "loads",
    "load",
}
JS_TAINT_SOURCE_RE = re.compile(
    r"\b(?:req\.(?:query|body|params|headers)|location\.(?:search|hash)|process\.argv|window\.location)\b"
)
JS_TAINT_SINK_RE = re.compile(
    r"\b(?:eval\s*\(|new\s+Function\s*\(|exec(?:Sync)?\s*\(|innerHTML\s*=|dangerouslySetInnerHTML\b)"
)


def _shannon_entropy(s: str) -> float:
    if not s:
        return 0.0
    freq: dict[str, int] = {}
    for ch in s:
        freq[ch] = freq.get(ch, 0) + 1
    n = len(s)
    return -sum((c / n) * math.log2(c / n) for c in freq.values())


def _mask_preview(raw: str) -> str:
    clean = raw.strip()
    if len(clean) <= 10:
        return "[REDACTED]"
    return f"{clean[:4]}...{clean[-3:]}"


def parse_unified_diff(diff_text: str) -> list[dict[str, Any]]:
    """Parse unified git diff output into per-hunk file/line records."""
    hunks: list[dict[str, Any]] = []
    cur_file = ""
    cur_header: list[str] = []
    cur_hunk: dict[str, Any] | None = None
    new_line = 0

    for line in diff_text.splitlines():
        if line.startswith("diff --git "):
            if cur_hunk:
                hunks.append(cur_hunk)
                cur_hunk = None
            cur_header = [line]
            cur_file = ""
        elif line.startswith("+++ b/"):
            cur_file = line[6:].strip()
            cur_header.append(line)
        elif line.startswith(("--- ", "index ", "new file", "deleted file", "old mode", "new mode")):
            cur_header.append(line)
        elif line.startswith("@@ "):
            if cur_hunk:
                hunks.append(cur_hunk)
            m = re.search(r"\+(\d+)", line)
            new_line = int(m.group(1)) if m else 1
            cur_hunk = {
                "file": cur_file,
                "fileHeader": list(cur_header),
                "hunkHeader": line,
                "lines": [],
                "added": [],
                "removed": [],
            }
        elif cur_hunk is not None:
            cur_hunk["lines"].append(line)
            if line.startswith("+") and not line.startswith("+++"):
                cur_hunk["added"].append((new_line, line[1:]))
                new_line += 1
            elif line.startswith("-") and not line.startswith("---"):
                cur_hunk["removed"].append(line[1:])
            elif not line.startswith("\\"):
                new_line += 1

    if cur_hunk:
        hunks.append(cur_hunk)
    return hunks


def scan_dlp_line(text: str) -> list[dict[str, str]]:
    """Scan a single line of text for hardcoded secrets or high-entropy creds."""
    hits: list[dict[str, str]] = []
    if "[REDACTED]" in text:
        return hits
    for rule_name, pat in DLP_RULES:
        m = pat.search(text)
        if m:
            hits.append({"rule": rule_name, "preview": _mask_preview(m.group(0))})
            return hits
    sm = SECRET_ASSIGN_RE.search(text)
    if sm:
        val = sm.group(1)
        if not val.startswith(("${", "$", "process.env", "os.environ")) and _shannon_entropy(val) >= 3.5:
            hits.append({"rule": "high_entropy_secret", "preview": _mask_preview(val)})
    return hits


def scan_diff_secrets_and_slop(diff_text: str) -> list[dict[str, Any]]:
    """Scan unified diff hunks for secret leaks and anti-slop regressions."""
    hunks = parse_unified_diff(diff_text)
    findings: list[dict[str, Any]] = []

    for h in hunks:
        fpath = h["file"]
        if not fpath:
            continue
        is_test = bool(blast_radius.TEST_FILE_RE.search(fpath))
        added_lines: list[tuple[int, str]] = h["added"]
        removed_lines: list[str] = h["removed"]

        for idx, (lineno, content) in enumerate(added_lines):
            stripped = content.strip()

            for hit in scan_dlp_line(content):
                findings.append({
                    "category": "secret",
                    "severity": "critical",
                    "file": fpath,
                    "line": lineno,
                    "rule": hit["rule"],
                    "detail": f"hardcoded credential ({hit['preview']})",
                })

            if PY_SWALLOW_RE.search(stripped):
                findings.append({
                    "category": "slop",
                    "severity": "high",
                    "file": fpath,
                    "line": lineno,
                    "rule": "swallowed_error",
                    "detail": stripped[:80],
                })
            elif PY_EXCEPT_HEAD_RE.match(stripped) and idx + 1 < len(added_lines):
                nxt = added_lines[idx + 1][1].strip()
                if nxt in ("pass", "..."):
                    findings.append({
                        "category": "slop",
                        "severity": "high",
                        "file": fpath,
                        "line": lineno,
                        "rule": "swallowed_error",
                        "detail": f"{stripped} {nxt}",
                    })

            if EMPTY_CATCH_RE.search(stripped):
                findings.append({
                    "category": "slop",
                    "severity": "high",
                    "file": fpath,
                    "line": lineno,
                    "rule": "swallowed_error",
                    "detail": stripped[:80],
                })

            if SUPPRESS_RE.search(content):
                findings.append({
                    "category": "slop",
                    "severity": "medium",
                    "file": fpath,
                    "line": lineno,
                    "rule": "check_suppression",
                    "detail": stripped[:80],
                })

            if not is_test and STUB_RE.search(content):
                findings.append({
                    "category": "slop",
                    "severity": "medium",
                    "file": fpath,
                    "line": lineno,
                    "rule": "stub_or_todo",
                    "detail": stripped[:80],
                })

        if is_test:
            rem_asserts = sum(1 for r in removed_lines if ASSERT_RE.search(r))
            add_asserts = sum(1 for _, a in added_lines if ASSERT_RE.search(a))
            if rem_asserts > add_asserts:
                first_ln = added_lines[0][0] if added_lines else 1
                findings.append({
                    "category": "slop",
                    "severity": "high",
                    "file": fpath,
                    "line": first_ln,
                    "rule": "weakened_test",
                    "detail": f"removed {rem_asserts} assertions, added only {add_asserts}",
                })

    return findings


def _expr_contains_taint(node: ast.AST, tainted: set[str]) -> set[str]:
    found: set[str] = set()
    for sub in ast.walk(node):
        if isinstance(sub, ast.Name) and (sub.id in tainted or sub.id in PY_TAINT_SOURCES):
            found.add(sub.id)
        elif isinstance(sub, ast.Attribute) and sub.attr in PY_TAINT_SOURCES:
            found.add(sub.attr)
        elif isinstance(sub, ast.Call) and isinstance(sub.func, ast.Name) and sub.func.id == "input":
            found.add("input()")
    return found


def _is_dangerous_py_call(node: ast.Call) -> str | None:
    callee = ""
    if isinstance(node.func, ast.Name):
        callee = node.func.id
    elif isinstance(node.func, ast.Attribute):
        callee = node.func.attr

    if callee in PY_DANGEROUS_SINKS:
        return callee
    if callee in ("run", "Popen", "call", "check_call", "check_output"):
        for kw in node.keywords:
            if kw.arg == "shell" and isinstance(kw.value, ast.Constant) and kw.value.value is True:
                return f"subprocess.{callee}(shell=True)"
    return None


def trace_python_taint(rel_path: str, text: str) -> list[dict[str, Any]]:
    """Lightweight intra-procedural AST source->sink taint tracer for Python."""
    try:
        tree = ast.parse(text, filename=rel_path)
    except SyntaxError:
        return []

    findings: list[dict[str, Any]] = []
    tainted: set[str] = set()

    for node in ast.walk(tree):
        if isinstance(node, ast.Assign):
            hits = _expr_contains_taint(node.value, tainted)
            if hits:
                for tgt in node.targets:
                    if isinstance(tgt, ast.Name):
                        tainted.add(tgt.id)
        elif isinstance(node, ast.AnnAssign) and node.value is not None:
            hits = _expr_contains_taint(node.value, tainted)
            if hits and isinstance(node.target, ast.Name):
                tainted.add(node.target.id)

    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        sink = _is_dangerous_py_call(node)
        if not sink:
            continue
        arg_taints: set[str] = set()
        for arg in node.args:
            arg_taints |= _expr_contains_taint(arg, tainted)
        for kw in node.keywords:
            arg_taints |= _expr_contains_taint(kw.value, tainted)
        if arg_taints:
            findings.append({
                "category": "taint",
                "severity": "high",
                "file": rel_path,
                "line": getattr(node, "lineno", 1),
                "rule": "taint_flow",
                "sink": sink,
                "taintedVars": sorted(arg_taints),
                "detail": f"tainted {', '.join(sorted(arg_taints))} reaches {sink}",
            })
    return findings


def trace_js_taint(rel_path: str, text: str) -> list[dict[str, Any]]:
    """Line-level source->sink taint heuristic for JS/TS files."""
    findings: list[dict[str, Any]] = []
    tainted_vars: set[str] = set()
    assign_re = re.compile(r"\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(.+)")

    for lineno, line in enumerate(text.splitlines(), start=1):
        m = assign_re.search(line)
        if m:
            var_name, rhs = m.group(1), m.group(2)
            if JS_TAINT_SOURCE_RE.search(rhs) or any(
                re.search(rf"\b{re.escape(tv)}\b", rhs) for tv in tainted_vars
            ):
                tainted_vars.add(var_name)

        sink_m = JS_TAINT_SINK_RE.search(line)
        if sink_m:
            hits = [tv for tv in sorted(tainted_vars) if re.search(rf"\b{re.escape(tv)}\b", line)]
            if JS_TAINT_SOURCE_RE.search(line):
                hits.append("request_input")
            if hits:
                sink_name = sink_m.group(0).rstrip("(=").strip()
                findings.append({
                    "category": "taint",
                    "severity": "high",
                    "file": rel_path,
                    "line": lineno,
                    "rule": "taint_flow",
                    "sink": sink_name,
                    "taintedVars": sorted(set(hits)),
                    "detail": f"tainted {', '.join(sorted(set(hits)))} reaches {sink_name}",
                })
    return findings


def trace_taint_files(root: Path, files: list[str]) -> list[dict[str, Any]]:
    findings: list[dict[str, Any]] = []
    for rel in files:
        p = (root / rel).resolve()
        if not p.is_file():
            continue
        suf = p.suffix.lower()
        try:
            text = p.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        if suf == ".py":
            findings.extend(trace_python_taint(rel, text))
        elif suf in (".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"):
            findings.extend(trace_js_taint(rel, text))
    return findings


def _check_contract_drift(root: Path, staged_files: list[str]) -> list[str]:
    warnings: list[str] = []
    db_path = contract_oracle.contracts_db_path()
    if not db_path.is_file():
        return warnings
    try:
        con = contract_oracle._open_db(db_path)
        try:
            row = con.execute("SELECT data FROM snapshots WHERE repo = ?", (str(root),)).fetchone()
        finally:
            con.close()
        if not row:
            return warnings
        old_snap = json.loads(row[0])
        current = contract_oracle.scan_repo_contracts(root)
        staged_set = set(staged_files)
        filtered_old = {k: v for k, v in old_snap.items() if k in staged_set}
        filtered_new = {k: v for k, v in current.items() if k in staged_set}
        delta = contract_oracle.diff_contracts(filtered_old, filtered_new)
        for item in delta.get("breaking", [])[:5]:
            warnings.append(f"[Contracts] {item}")
    except (OSError, ValueError, KeyError):
        return warnings
    return warnings


# ---------------------------------------------------------------- Allowlist Directives
ALLOW_DIRECTIVE_RE = re.compile(
    r"(?:#|//|/\*)\s*shadibrain-allow\s*:\s*([A-Za-z0-9_,* -]+)",
    re.IGNORECASE,
)


def parse_allow_directive(line: str) -> set[str]:
    """Extract allowlisted rule or category names from an inline comment directive."""
    m = ALLOW_DIRECTIVE_RE.search(line)
    if not m:
        return set()
    raw = m.group(1).split("*/")[0]
    return {tok.strip().lower() for tok in raw.split(",") if tok.strip()}


def load_allowlist_config(root: Path, config_path: Path | None = None) -> dict[str, list[str]]:
    """Load optional .shadibrain-precommit.json ignorePaths / ignoreRules config."""
    cfg_file = config_path or (root / ".shadibrain-precommit.json")
    if not cfg_file.is_file():
        return {"ignorePaths": [], "ignoreRules": []}
    try:
        data = json.loads(cfg_file.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return {"ignorePaths": [], "ignoreRules": []}
    if not isinstance(data, dict):
        return {"ignorePaths": [], "ignoreRules": []}
    paths = [str(p) for p in (data.get("ignorePaths") or []) if isinstance(p, str)]
    rules = [str(r).lower() for r in (data.get("ignoreRules") or []) if isinstance(r, str)]
    return {"ignorePaths": paths, "ignoreRules": rules}


def _path_ignored(rel_path: str, ignore_paths: list[str]) -> bool:
    norm = rel_path.replace("\\", "/")
    return any(fnmatch.fnmatch(norm, pat) for pat in ignore_paths)


def _rule_allowed(finding: dict[str, Any], tokens: set[str]) -> bool:
    if not tokens:
        return False
    if "all" in tokens or "*" in tokens:
        return True
    rule = str(finding.get("rule") or "").lower()
    cat = str(finding.get("category") or "").lower()
    return rule in tokens or cat in tokens


def build_staged_line_map(hunks: list[dict[str, Any]]) -> dict[str, set[int]]:
    """Map each staged file path to the exact set of added/modified line numbers."""
    line_map: dict[str, set[int]] = {}
    for h in hunks:
        fpath = h.get("file") or ""
        if not fpath:
            continue
        bucket = line_map.setdefault(fpath, set())
        for lineno, _ in h.get("added") or []:
            bucket.add(int(lineno))
    return line_map


def _file_inline_allows(root: Path, rel_path: str, hunks: list[dict[str, Any]]) -> dict[int, set[str]]:
    """Collect inline and previous-line shadibrain-allow directives for a file."""
    allows: dict[int, set[str]] = {}
    p = (root / rel_path).resolve()
    lines: list[str] = []
    if p.is_file():
        try:
            lines = p.read_text(encoding="utf-8", errors="ignore").splitlines()
        except OSError:
            lines = []
    for idx, content in enumerate(lines, start=1):
        toks = parse_allow_directive(content)
        if toks:
            allows.setdefault(idx, set()).update(toks)
            allows.setdefault(idx + 1, set()).update(toks)
    # Also scan hunk added lines (supports --diff-file without working tree files)
    for h in hunks:
        if h.get("file") != rel_path:
            continue
        for lineno, content in h.get("added") or []:
            toks = parse_allow_directive(content)
            if toks:
                allows.setdefault(lineno, set()).update(toks)
                allows.setdefault(lineno + 1, set()).update(toks)
    return allows


def run_staged_gate(
    cwd: Path,
    diff_text: str | None = None,
    *,
    scope_to_hunks: bool = True,
    strict_taint: bool = False,
    allowlist_path: Path | None = None,
) -> dict[str, Any]:
    root = cwd.resolve()
    if diff_text is None:
        r = subprocess.run(
            ["git", "diff", "--cached"],
            cwd=str(root),
            capture_output=True,
            text=True,
            timeout=8.0,
            errors="replace",
            check=False,
        )
        diff_text = r.stdout if r.returncode == 0 else ""

    if not diff_text.strip():
        return {
            "ok": True,
            "stagedFiles": [],
            "hunkScoped": scope_to_hunks,
            "blocking": [],
            "warnings": [],
            "suppressed": [],
            "findings": [],
        }

    cfg = load_allowlist_config(root, allowlist_path)
    hunks = parse_unified_diff(diff_text)
    line_map = build_staged_line_map(hunks)
    staged_files = sorted(f for f in line_map if not _path_ignored(f, cfg["ignorePaths"]))

    raw_findings = scan_diff_secrets_and_slop(diff_text)
    raw_taint = trace_taint_files(root, staged_files)

    if scope_to_hunks:
        scoped_taint: list[dict[str, Any]] = []
        for tf in raw_taint:
            added_lines = line_map.get(tf["file"], set())
            if tf["line"] in added_lines:
                scoped_taint.append(tf)
        raw_taint = scoped_taint

    allow_cache: dict[str, dict[int, set[str]]] = {}
    active_findings: list[dict[str, Any]] = []
    suppressed: list[dict[str, Any]] = []
    global_rules = set(cfg["ignoreRules"])

    for f in raw_findings + raw_taint:
        fpath = f["file"]
        if _path_ignored(fpath, cfg["ignorePaths"]):
            suppressed.append({**f, "suppressedBy": "ignorePaths"})
            continue
        if _rule_allowed(f, global_rules):
            suppressed.append({**f, "suppressedBy": "ignoreRules"})
            continue
        if fpath not in allow_cache:
            allow_cache[fpath] = _file_inline_allows(root, fpath, hunks)
        line_tokens = allow_cache[fpath].get(int(f["line"]), set())
        if _rule_allowed(f, line_tokens):
            suppressed.append({**f, "suppressedBy": "inline-directive"})
            continue
        active_findings.append(f)

    blocking: list[str] = []
    warnings: list[str] = []

    for f in active_findings:
        msg = f"[{f['category']}:{f['rule']}] {f['file']}:{f['line']} {f['detail']}"
        is_block = (
            (f["category"] in ("secret", "slop") and f["severity"] in ("critical", "high"))
            or (strict_taint and f["category"] == "taint" and f["severity"] in ("critical", "high"))
        )
        if is_block:
            blocking.append(msg)
        else:
            warnings.append(msg)

    warnings.extend(_check_contract_drift(root, staged_files))

    return {
        "ok": len(blocking) == 0,
        "stagedFiles": staged_files,
        "hunkScoped": scope_to_hunks,
        "blocking": blocking,
        "warnings": warnings,
        "suppressed": suppressed,
        "findings": active_findings,
    }


def main(argv: list[str] | None = None) -> int:
    if os.environ.get("SHADIBRAIN_BOOSTERS", "1") == "0":
        return 0
    ap = argparse.ArgumentParser(description="ShadiBrain zero-token Git pre-commit secret, taint, and slop scanner")
    ap.add_argument("--cwd", default=".")
    ap.add_argument("--diff-file", default="", help="Optional unified diff file instead of running git diff --cached")
    ap.add_argument("--all-lines", action="store_true", help="Scan entire staged files for taint instead of only staged hunks")
    ap.add_argument("--strict-taint", action="store_true", help="Escalate high-severity taint findings to blocking errors")
    ap.add_argument("--allowlist-file", default="", help="Optional path to .shadibrain-precommit.json allowlist config")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)

    diff_override: str | None = None
    if args.diff_file:
        diff_override = Path(args.diff_file).read_text(encoding="utf-8", errors="replace")

    res = run_staged_gate(
        Path(args.cwd),
        diff_text=diff_override,
        scope_to_hunks=not args.all_lines,
        strict_taint=args.strict_taint,
        allowlist_path=Path(args.allowlist_file) if args.allowlist_file else None,
    )
    if args.json:
        print(json.dumps(res, indent=2))
    else:
        for w in res["warnings"]:
            print(f"WARN  {w}", file=sys.stderr)
        for b in res["blocking"]:
            print(f"BLOCK {b}", file=sys.stderr)
    return 0 if res["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
