#!/usr/bin/env python3
"""Zero-Token Declarative Multi-File AST Codemod Engine (Python & JS/TS).

Replaces repetitive LLM edit turns with a single declarative JSON spec or CLI
invocation. Parses and syntax-checks every modified Python, JSON, and JS/TS
file before committing; any error rolls back the entire batch atomically.
"""

from __future__ import annotations

import argparse
import ast
import difflib
import json
import os
import re
from pathlib import Path
from typing import Any

SKIP_DIRS = {
    ".git",
    "node_modules",
    "dist",
    "build",
    ".venv",
    "venv",
    "__pycache__",
    "backups",
    "vendor",
    ".shadibrain",
}

DEFAULT_GLOBS = ["*.py", "*.js", "*.mjs", "*.cjs", "*.ts", "*.tsx", "*.jsx"]
JS_SUFFIXES = {".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"}


def _iter_files(root: Path, globs: list[str] | None = None) -> list[Path]:
    patterns = globs or DEFAULT_GLOBS
    out: list[Path] = []
    seen: set[Path] = set()
    for pat in patterns:
        for p in root.rglob(pat):
            if p.is_symlink() or not p.is_file() or p in seen:
                continue
            rel_parts = p.relative_to(root).parts
            if any(part in SKIP_DIRS for part in rel_parts):
                continue
            seen.add(p)
            out.append(p)
    return sorted(out)


def _scan_js_code_spans(text: str) -> list[tuple[int, int]]:
    """Return (start, end) slices of JS/TS source excluding strings and comments."""
    spans: list[tuple[int, int]] = []
    n = len(text)
    i = 0
    seg_start = 0

    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""

        # Line comment // ...
        if ch == "/" and nxt == "/":
            if i > seg_start:
                spans.append((seg_start, i))
            nl = text.find("\n", i + 2)
            i = n if nl == -1 else nl
            seg_start = i
            continue

        # Block comment /* ... */
        if ch == "/" and nxt == "*":
            if i > seg_start:
                spans.append((seg_start, i))
            end = text.find("*/", i + 2)
            i = n if end == -1 else end + 2
            seg_start = i
            continue

        # Single/double quoted strings and template literals
        if ch in ("'", '"', "`"):
            if i > seg_start:
                spans.append((seg_start, i))
            quote = ch
            i += 1
            while i < n:
                if text[i] == "\\":
                    i += 2
                    continue
                if text[i] == quote:
                    i += 1
                    break
                i += 1
            seg_start = i
            continue

        i += 1

    if seg_start < n:
        spans.append((seg_start, n))
    return spans


def _verify_js_syntax(text: str) -> str | None:
    """Verify balanced delimiters and closed strings/comments in JS/TS source."""
    n = len(text)
    i = 0
    stack: list[str] = []
    pairs = {"(": ")", "[": "]", "{": "}"}
    closers = {")", "]", "}"}

    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""

        if ch == "/" and nxt == "/":
            nl = text.find("\n", i + 2)
            i = n if nl == -1 else nl + 1
            continue
        if ch == "/" and nxt == "*":
            end = text.find("*/", i + 2)
            if end == -1:
                return "JS/TS syntax error: unterminated block comment"
            i = end + 2
            continue
        if ch in ("'", '"', "`"):
            quote = ch
            i += 1
            closed = False
            while i < n:
                if text[i] == "\\":
                    i += 2
                    continue
                if text[i] == "\n" and quote != "`":
                    return f"JS/TS syntax error: unterminated {quote} string"
                if text[i] == quote:
                    closed = True
                    i += 1
                    break
                i += 1
            if not closed:
                return f"JS/TS syntax error: unterminated {quote} literal"
            continue

        if ch in pairs:
            stack.append(pairs[ch])
        elif ch in closers:
            if not stack or stack[-1] != ch:
                return f"JS/TS syntax error: unmatched '{ch}'"
            stack.pop()
        i += 1

    if stack:
        return f"JS/TS syntax error: unclosed delimiter expecting '{stack[-1]}'"
    return None


def _verify_syntax(path: Path, text: str) -> str | None:
    suf = path.suffix.lower()
    if suf == ".py":
        try:
            ast.parse(text, filename=str(path))
        except SyntaxError as exc:
            return f"Python syntax error: {exc}"
    elif suf == ".json":
        try:
            json.loads(text.lstrip("\ufeff"))
        except (json.JSONDecodeError, ValueError) as exc:
            return f"JSON parse error: {exc}"
    elif suf in JS_SUFFIXES:
        return _verify_js_syntax(text)
    return None


def _replace_import(text: str, suffix: str, old_mod: str, new_mod: str) -> tuple[str, int]:
    if suffix == ".py":
        pat1 = re.compile(rf"^(\s*from\s+){re.escape(old_mod)}(\b)", re.MULTILINE)
        pat2 = re.compile(rf"^(\s*import\s+){re.escape(old_mod)}(\b)", re.MULTILINE)
        t1, c1 = pat1.subn(rf"\g<1>{new_mod}\g<2>", text)
        t2, c2 = pat2.subn(rf"\g<1>{new_mod}\g<2>", t1)
        return t2, c1 + c2
    pat = re.compile(rf"""(from\s+['"]|require\(\s*['"]){re.escape(old_mod)}(['"])""")
    return pat.subn(rf"\g<1>{new_mod}\g<2>", text)


def _rename_kwarg_python(text: str, func_name: str, old_kw: str, new_kw: str) -> tuple[str, int]:
    tree = ast.parse(text)
    lines = text.splitlines(keepends=True)
    edits_by_line: dict[int, list[tuple[int, int]]] = {}
    count = 0
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        callee = ""
        if isinstance(node.func, ast.Name):
            callee = node.func.id
        elif isinstance(node.func, ast.Attribute):
            callee = node.func.attr
        if func_name != "*" and callee != func_name:
            continue
        for kw in node.keywords:
            if kw.arg == old_kw and kw.lineno and kw.col_offset is not None:
                edits_by_line.setdefault(kw.lineno - 1, []).append(
                    (kw.col_offset, kw.col_offset + len(old_kw))
                )
                count += 1
    if not count:
        return text, 0
    for lidx, spans in edits_by_line.items():
        ln = lines[lidx]
        for scol, ecol in sorted(spans, reverse=True):
            if ln[scol:ecol] == old_kw:
                ln = ln[:scol] + new_kw + ln[ecol:]
        lines[lidx] = ln
    return "".join(lines), count


def _dispatch_op(path: Path, orig: str, op: str, spec: dict[str, Any]) -> tuple[str, int]:
    suf = path.suffix.lower()
    if op == "replace-import":
        return _replace_import(orig, suf, str(spec["from"]), str(spec["to"]))
    if op == "rename-kwarg":
        if suf != ".py":
            return orig, 0
        return _rename_kwarg_python(orig, str(spec.get("func", "*")), str(spec["from"]), str(spec["to"]))
    if op == "regex-replace":
        return re.subn(str(spec["pattern"]), str(spec["replacement"]), orig, flags=re.MULTILINE)
    raise ValueError(f"Unknown op: {op}")


SUPPORTED_OPS = ("replace-import", "rename-kwarg", "regex-replace")


def apply_codemod(cwd: Path, spec: dict[str, Any], dry_run: bool = False) -> dict[str, Any]:
    root = cwd.resolve()
    op = str(spec.get("op") or "").strip()
    if op not in SUPPORTED_OPS:
        return {"ok": False, "error": f"Unknown op: {op}"}

    globs = spec.get("globs") or None
    files = _iter_files(root, globs=globs)
    staged: list[tuple[Path, str, str, int]] = []
    errors: list[dict[str, str]] = []

    for p in files:
        try:
            orig = p.read_text(encoding="utf-8")
        except OSError:
            continue
        try:
            updated, cnt = _dispatch_op(p, orig, op, spec)
        except (SyntaxError, ValueError, KeyError, re.error) as exc:
            errors.append({"file": p.relative_to(root).as_posix(), "error": str(exc)})
            continue

        if cnt > 0 and updated != orig:
            verr = _verify_syntax(p, updated)
            if verr:
                errors.append({"file": p.relative_to(root).as_posix(), "error": verr})
            else:
                staged.append((p, orig, updated, cnt))

    if errors:
        return {
            "ok": False,
            "rolledBack": True,
            "errors": errors,
            "changedFiles": 0,
            "replacements": 0,
        }

    diffs: list[str] = []
    if not dry_run:
        written: list[tuple[Path, str]] = []
        try:
            for p, orig, updated, _ in staged:
                tmp = p.with_name(f"{p.name}.{os.getpid()}.tmp")
                tmp.write_text(updated, encoding="utf-8")
                os.replace(tmp, p)
                written.append((p, orig))
        except OSError as exc:
            rb_errors: list[dict[str, str]] = [{"file": "*", "error": str(exc)}]
            for p, orig in written:
                try:
                    p.write_text(orig, encoding="utf-8")
                except OSError as rb_exc:
                    rb_errors.append({"file": p.relative_to(root).as_posix(), "error": f"rollback failed: {rb_exc}"})
            return {"ok": False, "rolledBack": len(rb_errors) == 1, "errors": rb_errors}
    else:
        for p, orig, updated, _ in staged[:10]:
            rel = p.relative_to(root).as_posix()
            diff_lines = difflib.unified_diff(
                orig.splitlines(), updated.splitlines(), fromfile=f"a/{rel}", tofile=f"b/{rel}", lineterm=""
            )
            diffs.append("\n".join(list(diff_lines)[:40]))

    return {
        "ok": True,
        "dryRun": dry_run,
        "op": op,
        "changedFiles": len(staged),
        "replacements": sum(c for _, _, _, c in staged),
        "files": [{"file": p.relative_to(root).as_posix(), "replacements": c} for p, _, _, c in staged],
        "previewDiffs": diffs,
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="ShadiBrain Zero-Token Declarative AST Codemod Engine")
    ap.add_argument("--cwd", default=".")
    ap.add_argument("--spec", default="", help="Path to JSON codemod spec file (or inline JSON)")
    ap.add_argument("--op", default="", choices=["", *SUPPORTED_OPS])
    ap.add_argument("--from", dest="src", default="")
    ap.add_argument("--to", dest="dst", default="")
    ap.add_argument("--func", default="*")
    ap.add_argument("--glob", action="append", default=None)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)

    if args.spec:
        sp = Path(args.spec)
        spec = json.loads(sp.read_text(encoding="utf-8-sig")) if sp.is_file() else json.loads(args.spec)
    elif args.op:
        spec = {"op": args.op, "from": args.src, "to": args.dst, "func": args.func, "globs": args.glob}
        if args.op == "regex-replace":
            spec["pattern"] = args.src
            spec["replacement"] = args.dst
    else:
        ap.error("Provide --spec or --op")
        return 2

    res = apply_codemod(Path(args.cwd), spec, dry_run=args.dry_run)
    if args.json:
        print(json.dumps(res, indent=2))
    else:
        if not res.get("ok"):
            print("Codemod ABORTED (atomic rollback):", res.get("errors") or res.get("error"))
            return 1
        mode = "DRY-RUN" if args.dry_run else "APPLIED"
        print(f"Codemod [{mode}] {res['op']}: {res['replacements']} replacements across {res['changedFiles']} files")
        for f in res["files"][:20]:
            print(f"  {f['file']} ({f['replacements']})")
        for d in res.get("previewDiffs") or []:
            if d:
                print(d)
    return 0 if res.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
