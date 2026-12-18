#!/usr/bin/env python3
"""ShadiBrain Booster: Incremental AST File-Watcher & Query Daemon (0 tokens).

Incrementally indexes source-code symbols and import edges across git repositories
into a local SQLite FTS5 database (<shadibrain_home>/runtime/symbols.sqlite) for
sub-10ms zero-token symbol lookups and reverse-dependency queries.
"""

from __future__ import annotations

import argparse
import ast
import json
import os
import re
import shutil
import sqlite3
import subprocess
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any

from _paths import runtime_dir, shadibrain_home

SOURCE_EXTS = {".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".rs", ".go"}
SKIP_DIRS = {
    ".git", "node_modules", "dist", "build", ".next", "target", ".venv", "venv",
    "__pycache__", ".cache", ".turbo", "coverage", "backups", "vendor",
}
MAX_FILE_BYTES = 512_000

SYMBOL_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("fn", re.compile(r"^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)")),
    ("class", re.compile(r"^\s*(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z0-9_$]+)")),
    ("def", re.compile(r"^\s*(?:async\s+)?def\s+([A-Za-z0-9_]+)")),
    ("type", re.compile(r"^\s*(?:export\s+)?(?:interface|type)\s+([A-Za-z0-9_$]+)")),
    ("fn", re.compile(r"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z0-9_]+)")),
    ("struct", re.compile(r"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\s+([A-Za-z0-9_]+)")),
    ("func", re.compile(r"^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z0-9_]+)")),
    ("const", re.compile(r"^\s*(?:export\s+)?const\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*=>")),
]

JS_IMPORT_RE = re.compile(r"""(?:import\s+[^;]*?from\s+|require\s*\(\s*)['"]([^'"]+)['"]""")
GO_IMPORT_RE = re.compile(r"""^\s*(?:import\s+)?['"]([^'"]+)['"]""")
RUST_USE_RE = re.compile(r"^\s*use\s+([A-Za-z0-9_:]+)")


def db_path() -> Path:
    return runtime_dir() / "symbols.sqlite"


def open_db(path: Path | None = None) -> sqlite3.Connection:
    p = path or db_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(p), timeout=10.0)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("""
        CREATE TABLE IF NOT EXISTS file_meta (
            repo TEXT NOT NULL,
            relpath TEXT NOT NULL,
            mtime REAL NOT NULL,
            size INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (repo, relpath)
        )
    """)
    # Migrate older file_meta schema that lacked the size column.
    cols = {r[1] for r in conn.execute("PRAGMA table_info(file_meta)").fetchall()}
    if "size" not in cols:
        conn.execute("ALTER TABLE file_meta ADD COLUMN size INTEGER NOT NULL DEFAULT 0")
    conn.execute("""
        CREATE VIRTUAL TABLE IF NOT EXISTS symbols USING fts5(
            repo,
            relpath,
            line UNINDEXED,
            kind,
            name,
            sig
        )
    """)
    conn.execute("""
        CREATE TABLE IF NOT EXISTS edges (
            repo TEXT NOT NULL,
            src_file TEXT NOT NULL,
            target_ref TEXT NOT NULL,
            PRIMARY KEY (repo, src_file, target_ref)
        )
    """)
    return conn


def _extract_python_ast(text: str) -> tuple[list[tuple[int, str, str, str]], list[str]] | None:
    try:
        tree = ast.parse(text)
    except SyntaxError:
        return None
    lines = text.splitlines()
    syms: list[tuple[int, str, str, str]] = []
    edges: list[str] = []
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            ln = getattr(node, "lineno", 1)
            raw = lines[ln - 1] if 1 <= ln <= len(lines) else f"def {node.name}"
            syms.append((ln, "def", node.name, re.sub(r"\s+", " ", raw.strip())[:160]))
        elif isinstance(node, ast.ClassDef):
            ln = getattr(node, "lineno", 1)
            raw = lines[ln - 1] if 1 <= ln <= len(lines) else f"class {node.name}"
            syms.append((ln, "class", node.name, re.sub(r"\s+", " ", raw.strip())[:160]))
        elif isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name:
                    edges.append(alias.name)
        elif isinstance(node, ast.ImportFrom) and node.module:
            edges.append(node.module)
    syms.sort(key=lambda item: (item[0], item[2]))
    return syms, sorted(set(edges))


def extract_file_symbols_and_edges(fpath: Path) -> tuple[list[tuple[int, str, str, str]], list[str]]:
    try:
        if fpath.stat().st_size > MAX_FILE_BYTES:
            return [], []
        text = fpath.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return [], []

    suf = fpath.suffix.lower()
    if suf == ".py":
        parsed = _extract_python_ast(text)
        if parsed is not None:
            return parsed

    syms: list[tuple[int, str, str, str]] = []
    edges: set[str] = set()
    for idx, raw in enumerate(text.splitlines(), start=1):
        if len(raw) > 260:
            continue
        for kind, pat in SYMBOL_PATTERNS:
            m = pat.match(raw)
            if m:
                sig = re.sub(r"\s+", " ", raw.strip())[:160]
                syms.append((idx, kind, m.group(1), sig))
                break
        if suf in {".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"}:
            for im in JS_IMPORT_RE.finditer(raw):
                edges.add(im.group(1))
        elif suf == ".go":
            gm = GO_IMPORT_RE.match(raw)
            if gm:
                edges.add(gm.group(1))
        elif suf == ".rs":
            rm = RUST_USE_RE.match(raw)
            if rm:
                edges.add(rm.group(1))
    return syms, sorted(edges)


def extract_file_symbols(fpath: Path) -> list[tuple[int, str, str, str]]:
    syms, _ = extract_file_symbols_and_edges(fpath)
    return syms


def index_repo(repo_dir: Path, conn: sqlite3.Connection, run_graphify: bool = False) -> dict[str, Any]:
    root = repo_dir.resolve()
    repo_name = root.name
    existing = {
        row[0]: (row[1], row[2])
        for row in conn.execute(
            "SELECT relpath, mtime, size FROM file_meta WHERE repo = ?", (repo_name,)
        ).fetchall()
    }
    seen_files: set[str] = set()
    updated = 0
    total_syms = 0
    total_edges = 0

    for cur_root, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS and not d.startswith(".")]
        for fname in files:
            fpath = Path(cur_root) / fname
            if fpath.suffix.lower() not in SOURCE_EXTS:
                continue
            try:
                st = fpath.stat()
                mtime = st.st_mtime
                fsize = st.st_size
                rel = fpath.relative_to(root).as_posix()
            except (OSError, ValueError):
                continue
            seen_files.add(rel)
            prev = existing.get(rel)
            if prev is not None and prev[0] == mtime and prev[1] == fsize:
                continue
            syms, edges = extract_file_symbols_and_edges(fpath)
            conn.execute("DELETE FROM symbols WHERE repo = ? AND relpath = ?", (repo_name, rel))
            conn.execute("DELETE FROM edges WHERE repo = ? AND src_file = ?", (repo_name, rel))
            if syms:
                conn.executemany(
                    "INSERT INTO symbols(repo, relpath, line, kind, name, sig) VALUES (?, ?, ?, ?, ?, ?)",
                    [(repo_name, rel, ln, kind, name, sig) for ln, kind, name, sig in syms],
                )
                total_syms += len(syms)
            if edges:
                conn.executemany(
                    "INSERT OR IGNORE INTO edges(repo, src_file, target_ref) VALUES (?, ?, ?)",
                    [(repo_name, rel, tgt) for tgt in edges],
                )
                total_edges += len(edges)
            conn.execute(
                "INSERT OR REPLACE INTO file_meta(repo, relpath, mtime, size) VALUES (?, ?, ?, ?)",
                (repo_name, rel, mtime, fsize),
            )
            updated += 1

    removed = 0
    for old_rel in set(existing.keys()) - seen_files:
        conn.execute("DELETE FROM symbols WHERE repo = ? AND relpath = ?", (repo_name, old_rel))
        conn.execute("DELETE FROM edges WHERE repo = ? AND src_file = ?", (repo_name, old_rel))
        conn.execute("DELETE FROM file_meta WHERE repo = ? AND relpath = ?", (repo_name, old_rel))
        removed += 1

    conn.commit()

    graph_refreshed = False
    if run_graphify and (updated > 0 or removed > 0) and (root / "graphify-out").is_dir():
        gbin = shutil.which("graphify")
        if gbin:
            r = subprocess.run(
                [gbin, "update", "."],
                cwd=str(root),
                capture_output=True,
                text=True,
                timeout=60,
                check=False,
            )
            graph_refreshed = r.returncode == 0

    symbols_total = conn.execute(
        "SELECT COUNT(*) FROM symbols WHERE repo = ?", (repo_name,)
    ).fetchone()[0]
    return {
        "repo": repo_name,
        "path": str(root),
        "filesSeen": len(seen_files),
        "filesUpdated": updated,
        "filesRemoved": removed,
        "symbolsAdded": total_syms,
        "symbolsTotal": symbols_total,
        "edgesAdded": total_edges,
        "graphRefreshed": graph_refreshed,
    }


def query_symbols(
    term: str,
    repo: str = "",
    limit: int = 15,
    path: Path | None = None,
) -> list[dict[str, Any]]:
    cleaned = re.sub(r"[^A-Za-z0-9_$]+", " ", term or "").strip()
    if not cleaned:
        return []
    fts_expr = " ".join(f"{tok}*" for tok in cleaned.split())
    conn = open_db(path)
    try:
        if repo:
            cur = conn.execute(
                "SELECT repo, relpath, line, kind, name, sig FROM symbols "
                "WHERE symbols MATCH ? AND repo = ? ORDER BY bm25(symbols) LIMIT ?",
                (fts_expr, repo, limit),
            )
        else:
            cur = conn.execute(
                "SELECT repo, relpath, line, kind, name, sig FROM symbols "
                "WHERE symbols MATCH ? ORDER BY bm25(symbols) LIMIT ?",
                (fts_expr, limit),
            )
        return [
            {
                "repo": r[0],
                "relpath": r[1],
                "line": r[2],
                "kind": r[3],
                "name": r[4],
                "sig": r[5],
            }
            for r in cur.fetchall()
        ]
    finally:
        conn.close()


def query_dependents(
    target: str,
    repo: str = "",
    path: Path | None = None,
) -> list[dict[str, str]]:
    needle = (target or "").strip()
    if not needle:
        return []
    conn = open_db(path)
    try:
        like_pat = f"%{needle}%"
        if repo:
            cur = conn.execute(
                "SELECT repo, src_file, target_ref FROM edges "
                "WHERE target_ref LIKE ? AND repo = ? ORDER BY src_file",
                (like_pat, repo),
            )
        else:
            cur = conn.execute(
                "SELECT repo, src_file, target_ref FROM edges "
                "WHERE target_ref LIKE ? ORDER BY repo, src_file",
                (like_pat,),
            )
        return [{"repo": r[0], "file": r[1], "ref": r[2]} for r in cur.fetchall()]
    finally:
        conn.close()


def index_stats(path: Path | None = None) -> dict[str, Any]:
    p = path or db_path()
    if not p.is_file():
        return {"dbExists": False, "repos": 0, "files": 0, "symbols": 0, "edges": 0}
    conn = open_db(p)
    try:
        repos = conn.execute("SELECT COUNT(DISTINCT repo) FROM file_meta").fetchone()[0]
        files = conn.execute("SELECT COUNT(*) FROM file_meta").fetchone()[0]
        syms = conn.execute("SELECT COUNT(*) FROM symbols").fetchone()[0]
        edges = conn.execute("SELECT COUNT(*) FROM edges").fetchone()[0]
        return {
            "dbExists": True,
            "dbPath": str(p),
            "repos": repos,
            "files": files,
            "symbols": syms,
            "edges": edges,
        }
    finally:
        conn.close()


def discover_repos(base_dir: Path | None = None) -> list[Path]:
    repos: list[Path] = []
    seen: set[Path] = set()
    root = (base_dir or Path.cwd()).resolve()
    if (root / ".git").exists():
        repos.append(root)
        seen.add(root)
    sb_home = shadibrain_home()
    if sb_home.is_dir() and sb_home.resolve() not in seen and (sb_home / ".git").exists():
        repos.append(sb_home.resolve())
    return repos


def watch_repos(
    repos: list[Path],
    interval: float = 2.0,
    max_cycles: int = 0,
    db_file: Path | None = None,
    run_graphify: bool = False,
    stop_event: threading.Event | None = None,
    on_cycle: Callable[[int, list[dict[str, Any]]], None] | None = None,
) -> list[list[dict[str, Any]]]:
    """Run an incremental AST indexing loop until max_cycles or stop_event."""
    stopper = stop_event or threading.Event()
    targets = [Path(r).resolve() for r in repos if Path(r).is_dir()]
    history: list[list[dict[str, Any]]] = []
    cycle = 0
    conn = open_db(db_file)
    try:
        while not stopper.is_set():
            cycle += 1
            results = [index_repo(t, conn, run_graphify=run_graphify) for t in targets]
            history.append(results)
            if on_cycle is not None:
                on_cycle(cycle, results)
            if max_cycles > 0 and cycle >= max_cycles:
                break
            stopper.wait(max(0.05, float(interval)))
    finally:
        conn.close()
    return history


def _build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        prog="sb_graph_daemon.py",
        description="ShadiBrain zero-token incremental AST file-watcher and FTS5 symbol daemon",
    )
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_idx = sub.add_parser("index", help="Index one or more repos (default: auto-discover)")
    p_idx.add_argument("repos", nargs="*")
    p_idx.add_argument("--graphify", action="store_true")
    p_idx.add_argument("--db", default="")
    p_idx.add_argument("--json", action="store_true", dest="as_json")

    p_q = sub.add_parser("query", help="Sub-10ms FTS5 symbol lookup")
    p_q.add_argument("term")
    p_q.add_argument("--repo", default="")
    p_q.add_argument("--limit", type=int, default=15)
    p_q.add_argument("--db", default="")
    p_q.add_argument("--json", action="store_true", dest="as_json")

    p_dep = sub.add_parser("dependents", help="List files importing a target module or symbol")
    p_dep.add_argument("target")
    p_dep.add_argument("--repo", default="")
    p_dep.add_argument("--db", default="")
    p_dep.add_argument("--json", action="store_true", dest="as_json")

    p_w = sub.add_parser("watch", help="Watch repos and incrementally refresh symbols on change")
    p_w.add_argument("repos", nargs="*")
    p_w.add_argument("--interval", type=float, default=2.0)
    p_w.add_argument("--max-cycles", type=int, default=0)
    p_w.add_argument("--graphify", action="store_true")
    p_w.add_argument("--db", default="")
    p_w.add_argument("--json", action="store_true", dest="as_json")

    return ap


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    db_file = Path(args.db) if getattr(args, "db", "") else None

    if args.cmd == "index":
        targets = [Path(r) for r in args.repos] if args.repos else discover_repos()
        conn = open_db(db_file)
        try:
            results = [index_repo(t, conn, run_graphify=args.graphify) for t in targets if t.is_dir()]
        finally:
            conn.close()
        if args.as_json:
            print(json.dumps(results, indent=2))
        else:
            for res in results:
                print(
                    f"[{res['repo']}] seen={res['filesSeen']} updated={res['filesUpdated']} "
                    f"removed={res['filesRemoved']} syms={res['symbolsTotal']} graph={res['graphRefreshed']}"
                )
        return 0

    if args.cmd == "query":
        rows = query_symbols(args.term, repo=args.repo, limit=args.limit, path=db_file)
        if args.as_json:
            print(json.dumps(rows, indent=2))
        else:
            for r in rows:
                print(f"[{r['repo']}] {r['relpath']}:{r['line']} ({r['kind']}) {r['sig']}")
        return 0

    if args.cmd == "dependents":
        rows = query_dependents(args.target, repo=args.repo, path=db_file)
        if args.as_json:
            print(json.dumps(rows, indent=2))
        else:
            for r in rows:
                print(f"[{r['repo']}] {r['file']} -> {r['ref']}")
        return 0

    if args.cmd == "watch":
        targets = [Path(r) for r in args.repos] if args.repos else discover_repos()
        history = watch_repos(
            targets,
            interval=args.interval,
            max_cycles=args.max_cycles,
            db_file=db_file,
            run_graphify=args.graphify,
        )
        if args.as_json:
            print(json.dumps({"cycles": len(history), "last": history[-1] if history else []}, indent=2))
        return 0

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
