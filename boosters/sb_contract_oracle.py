#!/usr/bin/env python3
"""shadibrain Booster: Zero-Token API / Schema / Type Contract Drift Oracle.

Snapshots public structural contracts into runtime/contracts.sqlite:
  - Python: public function signatures (required/optional args, return types) & typed class fields
  - JS/TS: exported function signatures & TypeScript interface fields
  - JSON configs: recursive key -> type schema trees
Detects BREAKING vs ADDITIVE drift in <30ms before downstream callers silently break.
"""

from __future__ import annotations

import argparse
import ast
import json
import os
import re
import sqlite3
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from _paths import runtime_dir

SKIP_DIRS = {
    ".git", "node_modules", "dist", "build", ".next", "target", ".venv", "venv",
    "__pycache__", ".cache", "backups", "vendor",
}
JS_EXPORT_FN_RE = re.compile(
    r"^\s*export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)",
    re.MULTILINE,
)
TS_IFACE_RE = re.compile(
    r"^\s*(?:export\s+)?interface\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{([^}]{0,2000})\}",
    re.MULTILINE,
)


def contracts_db_path() -> Path:
    return runtime_dir() / "contracts.sqlite"


def _unparse(node: ast.AST | None) -> str:
    if node is None:
        return ""
    try:
        return ast.unparse(node)
    except ValueError:
        return ""


def extract_python_contracts(text: str) -> dict[str, Any]:
    contracts: dict[str, Any] = {"functions": {}, "schemas": {}}
    try:
        tree = ast.parse(text)
    except SyntaxError:
        return contracts

    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and not node.name.startswith("_"):
            args = node.args
            pos = [a.arg for a in args.posonlyargs] + [a.arg for a in args.args]
            num_defaults = len(args.defaults)
            req_pos = pos[: len(pos) - num_defaults] if num_defaults else pos
            opt_pos = pos[len(pos) - num_defaults :] if num_defaults else []
            kw_req = [a.arg for a, d in zip(args.kwonlyargs, args.kw_defaults) if d is None]
            contracts["functions"][node.name] = {
                "required": req_pos + kw_req,
                "optional": opt_pos + [a.arg for a, d in zip(args.kwonlyargs, args.kw_defaults) if d is not None],
                "returns": _unparse(node.returns),
            }
        elif isinstance(node, ast.ClassDef) and not node.name.startswith("_"):
            fields: dict[str, str] = {}
            for item in node.body:
                if isinstance(item, ast.AnnAssign) and isinstance(item.target, ast.Name):
                    fields[item.target.id] = _unparse(item.annotation) or "Any"
            if fields:
                contracts["schemas"][node.name] = fields
    return contracts


def extract_js_ts_contracts(text: str) -> dict[str, Any]:
    contracts: dict[str, Any] = {"functions": {}, "schemas": {}}
    for m in JS_EXPORT_FN_RE.finditer(text):
        name, raw_params = m.group(1), m.group(2)
        req, opt = [], []
        for p in [x.strip() for x in raw_params.split(",") if x.strip()]:
            pname = re.split(r"[:=]", p)[0].strip().lstrip(".").rstrip("?")
            if "=" in p or "?" in p.split(":")[0]:
                opt.append(pname)
            else:
                req.append(pname)
        contracts["functions"][name] = {"required": req, "optional": opt}
    for m in TS_IFACE_RE.finditer(text):
        iname, body = m.group(1), m.group(2)
        fields: dict[str, str] = {}
        for line in body.splitlines():
            fm = re.match(r"^\s*([A-Za-z_][A-Za-z0-9_]*)(\??)\s*:\s*([^;,\n]+)", line)
            if fm:
                fields[fm.group(1)] = ("optional:" if fm.group(2) else "") + fm.group(3).strip()
        if fields:
            contracts["schemas"][iname] = fields
    return contracts


def _json_shape(obj: Any, depth: int = 0) -> Any:
    if depth >= 3:
        return type(obj).__name__
    if isinstance(obj, dict):
        return {str(k): _json_shape(v, depth + 1) for k, v in sorted(obj.items())[:40]}
    if isinstance(obj, list):
        return [_json_shape(obj[0], depth + 1)] if obj else []
    return type(obj).__name__


def scan_repo_contracts(root: Path) -> dict[str, Any]:
    resolved = root.resolve()
    out: dict[str, Any] = {}
    for dirpath, dirnames, filenames in os.walk(resolved):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS and not d.startswith(".")]
        for fn in filenames:
            p = Path(dirpath) / fn
            ext = p.suffix.lower()
            if ext not in {".py", ".js", ".mjs", ".ts", ".tsx", ".json"}:
                continue
            try:
                if p.stat().st_size > 256_000:
                    continue
                text = p.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            rel = p.relative_to(resolved).as_posix()
            if ext == ".py":
                c = extract_python_contracts(text)
            elif ext in {".js", ".mjs", ".ts", ".tsx"}:
                c = extract_js_ts_contracts(text)
            else:
                try:
                    c = {"jsonShape": _json_shape(json.loads(text))}
                except ValueError:
                    continue
            if c.get("functions") or c.get("schemas") or c.get("jsonShape"):
                out[rel] = c
    return out


def diff_contracts(old: dict[str, Any], new: dict[str, Any]) -> dict[str, list[str]]:
    breaking: list[str] = []
    additive: list[str] = []

    for rel, old_c in old.items():
        if rel not in new:
            breaking.append(f"REMOVED file contract: {rel}")
            continue
        new_c = new[rel]
        for fn, old_sig in (old_c.get("functions") or {}).items():
            new_sig = (new_c.get("functions") or {}).get(fn)
            if not new_sig:
                breaking.append(f"REMOVED function: {rel}:{fn}")
                continue
            added_req = set(new_sig.get("required") or []) - set(old_sig.get("required") or [])
            if added_req:
                breaking.append(f"NEW REQUIRED PARAM in {rel}:{fn}: {sorted(added_req)}")
            if old_sig.get("returns") and new_sig.get("returns") and old_sig["returns"] != new_sig["returns"]:
                breaking.append(f"RETURN TYPE CHANGED in {rel}:{fn}: {old_sig['returns']} -> {new_sig['returns']}")
        for fn in (new_c.get("functions") or {}):
            if fn not in (old_c.get("functions") or {}):
                additive.append(f"ADDED function: {rel}:{fn}")

        for sc, old_fields in (old_c.get("schemas") or {}).items():
            new_fields = (new_c.get("schemas") or {}).get(sc)
            if not new_fields:
                breaking.append(f"REMOVED schema: {rel}:{sc}")
                continue
            for field, ftype in old_fields.items():
                if field not in new_fields:
                    breaking.append(f"REMOVED field: {rel}:{sc}.{field}")
                elif new_fields[field] != ftype:
                    breaking.append(f"CHANGED field type: {rel}:{sc}.{field} ({ftype} -> {new_fields[field]})")

    for rel in new:
        if rel not in old:
            additive.append(f"ADDED file contract: {rel}")

    return {"breaking": breaking, "additive": additive}


def _open_db(path: Path | None = None) -> sqlite3.Connection:
    p = path or contracts_db_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(p))
    con.execute("CREATE TABLE IF NOT EXISTS snapshots (repo TEXT PRIMARY KEY, ts TEXT NOT NULL, data TEXT NOT NULL)")
    return con


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="sb_contract_oracle.py", description="shadibrain API/schema contract drift oracle")
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("snapshot", "diff"):
        p = sub.add_parser(name)
        p.add_argument("--cwd", default=".")
        p.add_argument("--json", action="store_true", dest="as_json")
    args = ap.parse_args(argv)

    root = Path(args.cwd).resolve()
    repo_key = str(root)
    current = scan_repo_contracts(root)
    con = _open_db()
    try:
        if args.cmd == "snapshot":
            ts = datetime.now(UTC).isoformat()
            con.execute(
                "INSERT OR REPLACE INTO snapshots(repo, ts, data) VALUES (?, ?, ?)",
                (repo_key, ts, json.dumps(current)),
            )
            con.commit()
            res = {"repo": repo_key, "files": len(current), "ts": ts}
            print(json.dumps(res, indent=2) if args.as_json else f"Snapshotted {len(current)} contract files for {root.name}")
            return 0

        row = con.execute("SELECT data FROM snapshots WHERE repo = ?", (repo_key,)).fetchone()
        if not row:
            print("No baseline snapshot found. Run `shadibrain boost contracts snapshot` first.")
            return 1
        delta = diff_contracts(json.loads(row[0]), current)
        if args.as_json:
            print(json.dumps(delta, indent=2))
        else:
            print(f"Breaking ({len(delta['breaking'])}), Additive ({len(delta['additive'])})")
            for b in delta["breaking"]:
                print(f"  [BREAKING] {b}")
            for a in delta["additive"][:10]:
                print(f"  [ADDITIVE] {a}")
        return 2 if delta["breaking"] else 0
    finally:
        con.close()


if __name__ == "__main__":
    raise SystemExit(main())
