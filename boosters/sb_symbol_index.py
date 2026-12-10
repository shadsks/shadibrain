#!/usr/bin/env python3
"""ShadiBrain Booster: Incremental SQLite FTS5 Cross-Language Symbol Index (0 tokens).

Indexes functions, classes, types, structs, and arrow constants across Python, JS/TS,
Rust, and Go into a local SQLite FTS5 database for sub-10ms zero-token symbol lookups.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
from pathlib import Path
from typing import Any

from _paths import runtime_dir

SOURCE_EXTS = {".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".rs", ".go"}
SKIP_DIRS = {
    ".git", "node_modules", "dist", "build", ".next", "target", ".venv", "venv",
    "__pycache__", ".cache", ".turbo", "coverage", "backups", "vendor",
}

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


def db_path() -> Path:
    return runtime_dir() / "symbols.sqlite"


def open_db(path: Path | None = None) -> sqlite3.Connection:
    p = path or db_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(p))
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("""
        CREATE TABLE IF NOT EXISTS file_meta (
            repo TEXT NOT NULL,
            relpath TEXT NOT NULL,
            mtime REAL NOT NULL,
            PRIMARY KEY (repo, relpath)
        )
    """)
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
    return conn


def extract_file_symbols(fpath: Path) -> list[tuple[int, str, str, str]]:
    out: list[tuple[int, str, str, str]] = []
    try:
        if fpath.stat().st_size > 512_000:
            return out
        lines = fpath.read_text(encoding="utf-8", errors="ignore").splitlines()
    except OSError:
        return out
    for idx, raw in enumerate(lines, start=1):
        if len(raw) > 260:
            continue
        for kind, pat in SYMBOL_PATTERNS:
            m = pat.match(raw)
            if m:
                sig = re.sub(r"\s+", " ", raw.strip())[:160]
                out.append((idx, kind, m.group(1), sig))
                break
    return out


def index_repo(repo_dir: Path, conn: sqlite3.Connection) -> dict[str, Any]:
    root = repo_dir.resolve()
    repo_name = root.name
    existing = dict(
        conn.execute("SELECT relpath, mtime FROM file_meta WHERE repo = ?", (repo_name,)).fetchall()
    )
    seen_files: set[str] = set()
    updated = 0
    total_syms = 0

    for cur_root, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS and not d.startswith(".")]
        for fname in files:
            fpath = Path(cur_root) / fname
            if fpath.suffix.lower() not in SOURCE_EXTS:
                continue
            try:
                mtime = fpath.stat().st_mtime
                rel = fpath.relative_to(root).as_posix()
            except (OSError, ValueError):
                continue
            seen_files.add(rel)
            if existing.get(rel) == mtime:
                continue
            syms = extract_file_symbols(fpath)
            conn.execute("DELETE FROM symbols WHERE repo = ? AND relpath = ?", (repo_name, rel))
            if syms:
                conn.executemany(
                    "INSERT INTO symbols(repo, relpath, line, kind, name, sig) VALUES (?, ?, ?, ?, ?, ?)",
                    [(repo_name, rel, ln, kind, name, sig) for ln, kind, name, sig in syms],
                )
            conn.execute(
                "INSERT OR REPLACE INTO file_meta(repo, relpath, mtime) VALUES (?, ?, ?)",
                (repo_name, rel, mtime),
            )
            updated += 1
            total_syms += len(syms)

    # Remove deleted files
    for stale in set(existing.keys()) - seen_files:
        conn.execute("DELETE FROM symbols WHERE repo = ? AND relpath = ?", (repo_name, stale))
        conn.execute("DELETE FROM file_meta WHERE repo = ? AND relpath = ?", (repo_name, stale))

    conn.commit()
    total_indexed = conn.execute("SELECT COUNT(*) FROM symbols WHERE repo = ?", (repo_name,)).fetchone()[0]
    return {
        "repo": repo_name,
        "filesSeen": len(seen_files),
        "filesUpdated": updated,
        "symbolsUpdated": total_syms,
        "symbolsTotal": total_indexed,
    }


def query_symbols(term: str, conn: sqlite3.Connection, limit: int = 20, repo: str | None = None) -> list[dict[str, Any]]:
    cleaned = re.sub(r"[^A-Za-z0-9_$]+", " ", term).strip()
    if not cleaned:
        return []
    fts_expr = " ".join(f"{tok}*" for tok in cleaned.split())
    sql = "SELECT repo, relpath, line, kind, name, sig FROM symbols WHERE symbols MATCH ?"
    params: list[Any] = [fts_expr]
    if repo:
        sql += " AND repo = ?"
        params.append(repo)
    sql += " ORDER BY bm25(symbols) LIMIT ?"
    params.append(limit)
    rows = conn.execute(sql, params).fetchall()
    return [
        {"repo": r[0], "file": r[1], "line": r[2], "kind": r[3], "name": r[4], "sig": r[5]}
        for r in rows
    ]


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="sb_symbol_index.py", description="ShadiBrain zero-token FTS5 symbol index")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_idx = sub.add_parser("index", help="Index one or more directories")
    p_idx.add_argument("dirs", nargs="*", default=["."])
    p_idx.add_argument("--json", action="store_true", dest="as_json")

    p_q = sub.add_parser("query", help="Query indexed symbols")
    p_q.add_argument("term")
    p_q.add_argument("--limit", type=int, default=15)
    p_q.add_argument("--repo", default=None)
    p_q.add_argument("--json", action="store_true", dest="as_json")

    args = ap.parse_args(argv)
    conn = open_db()
    try:
        if args.cmd == "index":
            results = [index_repo(Path(d), conn) for d in args.dirs]
            if args.as_json:
                print(json.dumps(results, indent=2))
            else:
                for r in results:
                    print(f"[{r['repo']}] {r['filesSeen']} files ({r['filesUpdated']} updated), {r['symbolsTotal']} symbols indexed")
            return 0

        if args.cmd == "query":
            hits = query_symbols(args.term, conn, limit=args.limit, repo=args.repo)
            if args.as_json:
                print(json.dumps(hits, indent=2))
            elif not hits:
                print(f"No symbols matched '{args.term}'. Run `shadibrain boost index .` first.")
            else:
                for h in hits:
                    print(f"{h['repo']}/{h['file']}:{h['line']} [{h['kind']}] {h['name']} | {h['sig']}")
            return 0
    finally:
        conn.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
