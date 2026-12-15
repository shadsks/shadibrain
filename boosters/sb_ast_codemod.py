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
import io
import json
import os
import re
import tokenize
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


def _detect_eol(text: str) -> str:
    return "\r\n" if "\r\n" in text else "\n"


def _rename_symbol_python(text: str, old: str, new: str) -> tuple[str, int]:
    """Token-exact Python identifier rename (never touches strings or comments)."""
    if not old.isidentifier() or not new.isidentifier():
        raise ValueError(f"Invalid Python identifier rename: {old!r} -> {new!r}")
    tokens = list(tokenize.generate_tokens(io.StringIO(text).readline))
    lines = text.splitlines(keepends=True)
    edits_by_line: dict[int, list[tuple[int, int]]] = {}
    count = 0
    for tok in tokens:
        if tok.type == tokenize.NAME and tok.string == old:
            sline, scol = tok.start
            _, ecol = tok.end
            edits_by_line.setdefault(sline - 1, []).append((scol, ecol))
            count += 1
    if not count:
        return text, 0
    for lidx, spans in edits_by_line.items():
        ln = lines[lidx]
        for scol, ecol in sorted(spans, reverse=True):
            ln = ln[:scol] + new + ln[ecol:]
        lines[lidx] = ln
    return "".join(lines), count


def _rename_symbol_js(text: str, old: str, new: str) -> tuple[str, int]:
    """Lexer-aware JS/TS identifier rename (skips strings, templates, comments)."""
    ident_re = re.compile(r"^[A-Za-z_$][A-Za-z0-9_$]*$")
    if not ident_re.match(old) or not ident_re.match(new):
        raise ValueError(f"Invalid JS/TS identifier rename: {old!r} -> {new!r}")
    pat = re.compile(rf"\b{re.escape(old)}\b")
    spans = _scan_js_code_spans(text)
    parts: list[str] = []
    pos = 0
    total = 0
    for start, end in spans:
        if start > pos:
            parts.append(text[pos:start])
        seg, cnt = pat.subn(new, text[start:end])
        parts.append(seg)
        total += cnt
        pos = end
    if pos < len(text):
        parts.append(text[pos:])
    return "".join(parts), total


def _add_import_python(
    text: str,
    module: str,
    symbols: list[str] | None = None,
    statement: str = "",
) -> tuple[str, int]:
    """AST-aware Python import insertion after docstring and __future__ imports."""
    tree = ast.parse(text)
    syms = [s.strip() for s in (symbols or []) if s.strip()]
    stmt = statement.strip() or (f"from {module} import {', '.join(syms)}" if syms else f"import {module}")

    # Idempotency check via AST
    for node in tree.body:
        if isinstance(node, ast.Import) and not syms:
            if any(alias.name == module for alias in node.names):
                return text, 0
        elif isinstance(node, ast.ImportFrom) and node.module == module:
            existing = {alias.name for alias in node.names}
            if not syms or all(s in existing for s in syms):
                return text, 0
    if stmt in text.splitlines():
        return text, 0

    eol = _detect_eol(text)
    lines = text.splitlines(keepends=True)
    insert_at = 0

    # Skip shebang and encoding comments
    while insert_at < len(lines) and (
        lines[insert_at].startswith("#!") or "coding" in lines[insert_at] and lines[insert_at].lstrip().startswith("#")
    ):
        insert_at += 1

    # Advance past module docstring, __future__ imports, and existing top-level imports
    body = tree.body
    idx = 0
    if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant) and isinstance(body[0].value.value, str):
        insert_at = max(insert_at, body[0].end_lineno or body[0].lineno)
        idx = 1

    last_import_end = 0
    for node in body[idx:]:
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            last_import_end = node.end_lineno or node.lineno
        else:
            break
    if last_import_end:
        insert_at = max(insert_at, last_import_end)

    line_to_add = stmt + eol
    if insert_at > 0 and insert_at <= len(lines) and not lines[insert_at - 1].endswith(("\n", "\r")):
        lines[insert_at - 1] += eol
    lines.insert(insert_at, line_to_add)
    return "".join(lines), 1


def _add_import_js(
    text: str,
    module: str,
    symbols: list[str] | None = None,
    statement: str = "",
    style: str = "",
) -> tuple[str, int]:
    """Insert an ESM or CJS import into JS/TS source without clobbering headers."""
    syms = [s.strip() for s in (symbols or []) if s.strip()]
    use_cjs = style == "cjs" or (
        style != "esm" and "require(" in text and not re.search(r"^\s*import\s+", text, re.MULTILINE)
    )
    if statement.strip():
        stmt = statement.strip()
    elif use_cjs:
        binding = f"{{ {', '.join(syms)} }}" if syms else re.sub(r"[^A-Za-z0-9_$]", "_", module.split("/")[-1])
        stmt = f"const {binding} = require('{module}');"
    else:
        binding = f"{{ {', '.join(syms)} }}" if syms else re.sub(r"[^A-Za-z0-9_$]", "_", module.split("/")[-1])
        stmt = f"import {binding} from '{module}';"

    # Idempotency check
    mod_pat = re.compile(rf"""(from\s+['"]|require\(\s*['"]){re.escape(module)}['"]""")
    if stmt in text.splitlines():
        return text, 0
    if mod_pat.search(text) and (not syms or all(re.search(rf"\b{re.escape(s)}\b", text) for s in syms)):
        return text, 0

    eol = _detect_eol(text)
    lines = text.splitlines(keepends=True)
    insert_at = 0
    in_block_comment = False

    for idx, ln in enumerate(lines):
        stripped = ln.strip()
        if in_block_comment:
            insert_at = idx + 1
            if "*/" in stripped:
                in_block_comment = False
            continue
        if idx == 0 and stripped.startswith("#!"):
            insert_at = idx + 1
            continue
        if stripped.startswith("/*"):
            insert_at = idx + 1
            if "*/" not in stripped:
                in_block_comment = True
            continue
        if stripped.startswith("//") or stripped in ("'use strict';", '"use strict";'):
            insert_at = idx + 1
            continue
        if re.match(r"^(import\s+|const\s+.+=\s*require\()", stripped):
            insert_at = idx + 1
            continue
        if not stripped:
            continue
        break

    if insert_at > 0 and insert_at <= len(lines) and not lines[insert_at - 1].endswith(("\n", "\r")):
        lines[insert_at - 1] += eol
    lines.insert(insert_at, stmt + eol)
    return "".join(lines), 1


def _add_guard_clause_python(
    text: str,
    func_name: str,
    condition: str,
    return_value: str = "None",
    statement: str = "",
) -> tuple[str, int]:
    """Inject an AST-verified early-return guard clause at top of Python functions."""
    if not condition.strip():
        raise ValueError("guard-clause requires a non-empty 'condition'")
    tree = ast.parse(text)
    eol = _detect_eol(text)
    lines = text.splitlines(keepends=True)
    guard_head = f"if {condition.strip()}:"
    guard_body = statement.strip() or f"return {return_value}"

    insertions: list[tuple[int, str]] = []
    for node in ast.walk(tree):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        if func_name != "*" and node.name != func_name:
            continue
        if not node.body:
            continue

        body_idx = 0
        first = node.body[0]
        if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant) and isinstance(first.value.value, str):
            body_idx = 1

        # Idempotency check in first 2 executable statements
        already = False
        for stmt_node in node.body[body_idx : body_idx + 2]:
            src_line = lines[stmt_node.lineno - 1].strip()
            if src_line == guard_head:
                already = True
                break
        if already:
            continue

        if body_idx < len(node.body):
            target_line = node.body[body_idx].lineno - 1
            indent = re.match(r"^(\s*)", lines[target_line]).group(1)
        else:
            target_line = (first.end_lineno or first.lineno)
            def_indent = re.match(r"^(\s*)", lines[node.lineno - 1]).group(1)
            indent = def_indent + "    "

        snippet = f"{indent}{guard_head}{eol}{indent}    {guard_body}{eol}"
        insertions.append((target_line, snippet))

    if not insertions:
        return text, 0

    for line_idx, snippet in sorted(insertions, key=lambda x: x[0], reverse=True):
        lines.insert(line_idx, snippet)
    return "".join(lines), len(insertions)


def _add_guard_clause_js(
    text: str,
    func_name: str,
    condition: str,
    return_value: str = "null",
    statement: str = "",
) -> tuple[str, int]:
    """Inject an early-return guard clause into JS/TS functions inside code spans."""
    if not condition.strip():
        raise ValueError("guard-clause requires a non-empty 'condition'")
    eol = _detect_eol(text)
    body_stmt = statement.strip() or f"return {return_value};"
    guard_check = f"if ({condition.strip()})"

    name_pat = r"[A-Za-z_$][A-Za-z0-9_$]*" if func_name == "*" else re.escape(func_name)
    fn_re = re.compile(
        rf"(?:(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+{name_pat}\s*\([^)]*\)\s*(?::[^{{]+)?\{{)"
        rf"|(?:(?:export\s+)?(?:const|let|var)\s+{name_pat}\s*=\s*(?:async\s*)?\([^)]*\)\s*(?::[^=]+)?=>\s*\{{)"
    )

    insert_offsets: list[tuple[int, str]] = []
    for start, end in _scan_js_code_spans(text):
        seg = text[start:end]
        for m in fn_re.finditer(seg):
            brace_pos = start + m.end()
            lookahead = text[brace_pos : brace_pos + 160]
            if guard_check in lookahead:
                continue
            line_start = text.rfind("\n", 0, start + m.start()) + 1
            base_indent = re.match(r"^([ \t]*)", text[line_start:]).group(1)
            inner_indent = base_indent + "  "
            snippet = f"{eol}{inner_indent}{guard_check} {{ {body_stmt} }}"
            insert_offsets.append((brace_pos, snippet))

    if not insert_offsets:
        return text, 0

    out = text
    for offset, snippet in sorted(insert_offsets, key=lambda x: x[0], reverse=True):
        out = out[:offset] + snippet + out[offset:]
    return out, len(insert_offsets)


def _dispatch_op(path: Path, orig: str, op: str, spec: dict[str, Any]) -> tuple[str, int]:
    suf = path.suffix.lower()
    if op == "rename-symbol":
        old, new = str(spec["from"]), str(spec["to"])
        if suf == ".py":
            return _rename_symbol_python(orig, old, new)
        return _rename_symbol_js(orig, old, new)
    if op == "add-import":
        module = str(spec.get("module") or spec.get("from") or "")
        symbols = spec.get("symbols") or ([spec["symbol"]] if spec.get("symbol") else [])
        statement = str(spec.get("statement") or "")
        if not module and not statement:
            raise ValueError("add-import requires 'module' or 'statement'")
        if suf == ".py":
            return _add_import_python(orig, module, symbols, statement)
        if suf in JS_SUFFIXES:
            return _add_import_js(orig, module, symbols, statement, str(spec.get("style") or ""))
        return orig, 0
    if op == "guard-clause":
        func = str(spec.get("func") or "*")
        condition = str(spec.get("condition") or "")
        statement = str(spec.get("statement") or "")
        if suf == ".py":
            ret = str(spec.get("returnValue") or spec.get("return_value") or "None")
            return _add_guard_clause_python(orig, func, condition, ret, statement)
        if suf in JS_SUFFIXES:
            ret = str(spec.get("returnValue") or spec.get("return_value") or "null")
            return _add_guard_clause_js(orig, func, condition, ret, statement)
        return orig, 0
    if op == "replace-import":
        return _replace_import(orig, suf, str(spec["from"]), str(spec["to"]))
    if op == "rename-kwarg":
        if suf != ".py":
            return orig, 0
        return _rename_kwarg_python(orig, str(spec.get("func", "*")), str(spec["from"]), str(spec["to"]))
    if op == "regex-replace":
        return re.subn(str(spec["pattern"]), str(spec["replacement"]), orig, flags=re.MULTILINE)
    raise ValueError(f"Unknown op: {op}")


SUPPORTED_OPS = (
    "rename-symbol",
    "add-import",
    "guard-clause",
    "replace-import",
    "rename-kwarg",
    "regex-replace",
)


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
        except (SyntaxError, ValueError, KeyError, re.error, tokenize.TokenError) as exc:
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
    ap.add_argument("--module", default="", help="Module name for add-import")
    ap.add_argument("--symbol", action="append", default=None, help="Symbol name(s) for add-import")
    ap.add_argument("--style", default="", choices=["", "esm", "cjs"], help="Import style for JS/TS add-import")
    ap.add_argument("--condition", default="", help="Guard condition expression for guard-clause")
    ap.add_argument("--return-value", dest="return_value", default="", help="Early return value for guard-clause")
    ap.add_argument("--statement", default="", help="Custom statement for add-import or guard-clause")
    ap.add_argument("--glob", action="append", default=None)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)

    if args.spec:
        sp = Path(args.spec)
        spec = json.loads(sp.read_text(encoding="utf-8-sig")) if sp.is_file() else json.loads(args.spec)
    elif args.op:
        spec = {
            "op": args.op,
            "from": args.src,
            "to": args.dst,
            "func": args.func,
            "module": args.module,
            "symbols": args.symbol or [],
            "style": args.style,
            "condition": args.condition,
            "returnValue": args.return_value,
            "statement": args.statement,
            "globs": args.glob,
        }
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
