#!/usr/bin/env python3
"""shadibrain Booster: Local Hybrid BM25 + Semantic RRF + Temporal-Decay Memory Engine (0 tokens).

Indexes Markdown knowledge directories (project docs/, ADRs, optional Obsidian vault) into
runtime/memory.sqlite using SQLite FTS5 BM25 + deterministic 128-dim blake2b subword vectors
stored as packed float32 BLOBs (`vec_blob`, with backwards-compatible `vec` JSON column).
Queries fuse BM25 rank + cosine similarity via Reciprocal Rank Fusion (RRF) with exponential
recency decay. Zero external dependencies, <25ms query latency, 0 LLM tokens.
"""

from __future__ import annotations

import argparse
import hashlib
import heapq
import json
import math
import operator
import os
import re
import sqlite3
import struct
import time
from collections import Counter
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from _paths import runtime_dir, shadibrain_home, vault_dir

WORD_RE = re.compile(r"[a-z0-9][a-z0-9_+-]{1,}", re.IGNORECASE)
STOPWORDS = {
    "the", "and", "for", "with", "that", "this", "from", "into", "when", "only",
    "use", "your", "are", "not", "all", "any", "can", "will", "have", "has",
    "was", "were", "but", "they", "them", "then", "than", "also", "just",
}
VECTOR_DIM = 128
_VEC_STRUCT = struct.Struct(f"<{VECTOR_DIM}f")
_SUMPROD = getattr(math, "sumprod", None)
# Only a non-positive cosine is treated as no vector signal. A small positive cosine (long docs) still earns a rank.
MIN_COSINE = 0.0


def memory_db_path() -> Path:
    return runtime_dir() / "memory.sqlite"


def open_db(path: Path | None = None) -> sqlite3.Connection:
    p = path or memory_db_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(p))
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=NORMAL")
    con.execute("PRAGMA temp_store=MEMORY")
    con.execute("PRAGMA cache_size=-16000")
    con.execute("""
        CREATE TABLE IF NOT EXISTS docs (
            path TEXT PRIMARY KEY,
            source TEXT NOT NULL,
            title TEXT NOT NULL,
            mtime REAL NOT NULL,
            size INTEGER NOT NULL,
            vec TEXT NOT NULL,
            snippet TEXT NOT NULL,
            vec_blob BLOB
        )
    """)
    # Idempotent upgrade for existing memory.sqlite databases created before vec_blob
    try:
        con.execute("ALTER TABLE docs ADD COLUMN vec_blob BLOB")
    except sqlite3.OperationalError as exc:
        _ = exc
    con.execute("""
        CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
            path UNINDEXED, title, body, tokenize='porter unicode61'
        )
    """)
    return con


def pack_vector(vec: Sequence[float]) -> bytes:
    return _VEC_STRUCT.pack(*vec)


def unpack_vector(blob: bytes) -> tuple[float, ...]:
    return _VEC_STRUCT.unpack(blob)


def embed_text(text: str) -> list[float]:
    vec = [0.0] * VECTOR_DIM
    tokens = [w.lower() for w in WORD_RE.findall(text) if w.lower() not in STOPWORDS]
    counts = Counter(tokens)
    for tok, cnt in counts.items():
        w = 1.0 + math.log(cnt)
        h = int.from_bytes(hashlib.blake2b(tok.encode("utf-8"), digest_size=4).digest(), "big")
        vec[h % VECTOR_DIM] += (1.0 if (h >> 8) & 1 else -1.0) * w * 1.4
        if len(tok) >= 4:
            padded = f"<{tok}>"
            for i in range(len(padded) - 2):
                tri = padded[i : i + 3]
                th = int.from_bytes(hashlib.blake2b(tri.encode("utf-8"), digest_size=4).digest(), "big")
                vec[th % VECTOR_DIM] += (1.0 if (th >> 8) & 1 else -1.0) * (w * 0.35)
    norm = math.sqrt(sum(v * v for v in vec)) or 1.0
    inv = 1.0 / norm
    return [round(v * inv, 4) for v in vec]


def cosine(a: Sequence[float], b: Sequence[float]) -> float:
    if _SUMPROD is not None:
        return _SUMPROD(a, b)
    return sum(map(operator.mul, a, b))


def index_dirs(dirs: list[tuple[str, Path]], con: sqlite3.Connection) -> dict[str, Any]:
    # Preload existing (path -> mtime) in one query instead of N+1 queries per file
    existing: dict[str, float] = dict(con.execute("SELECT path, mtime FROM docs").fetchall())
    indexed = 0
    skipped = 0
    doc_batch: list[tuple[str, str, str, float, int, str, str, bytes]] = []
    fts_del_batch: list[tuple[str]] = []
    fts_ins_batch: list[tuple[str, str, str]] = []

    for source, root in dirs:
        if not root.is_dir():
            continue
        resolved_root = root.resolve()
        stack = [str(resolved_root)]
        while stack:
            cur_dir = stack.pop()
            try:
                with os.scandir(cur_dir) as it:
                    entries = list(it)
            except OSError:
                continue
            for ent in entries:
                name = ent.name
                try:
                    if ent.is_dir(follow_symlinks=False):
                        if not name.startswith(".") and name not in {"node_modules", "backups"}:
                            stack.append(ent.path)
                        continue
                    if not name.lower().endswith(".md") or not ent.is_file(follow_symlinks=False):
                        continue
                    st = ent.stat(follow_symlinks=False)
                    if st.st_size > 256_000:
                        continue
                    key = ent.path
                    if existing.get(key) == st.st_mtime:
                        skipped += 1
                        continue
                    body = Path(key).read_text(encoding="utf-8", errors="ignore")
                except OSError:
                    continue
                first_h = re.search(r"^#\s+(.+)$", body, re.MULTILINE)
                title = first_h.group(1).strip() if first_h else Path(name).stem
                vec_list = embed_text(f"{title}\n{body[:16000]}")
                vec_json = json.dumps(vec_list)
                vec_blob = pack_vector(vec_list)
                snippet = re.sub(r"\s+", " ", body[:240]).strip()
                doc_batch.append((key, source, title, st.st_mtime, st.st_size, vec_json, snippet, vec_blob))
                if key in existing:
                    fts_del_batch.append((key,))
                fts_ins_batch.append((key, title, body[:32000]))
                existing[key] = st.st_mtime
                indexed += 1

    if doc_batch:
        con.executemany(
            "INSERT OR REPLACE INTO docs(path, source, title, mtime, size, vec, snippet, vec_blob) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            doc_batch,
        )
    if fts_del_batch:
        con.executemany("DELETE FROM docs_fts WHERE path = ?", fts_del_batch)
    if fts_ins_batch:
        con.executemany("INSERT INTO docs_fts(path, title, body) VALUES (?, ?, ?)", fts_ins_batch)
    if doc_batch or fts_del_batch:
        con.commit()

    total = con.execute("SELECT COUNT(*) FROM docs").fetchone()[0]
    return {"indexed": indexed, "skipped": skipped, "total": total}


def query_memory(q: str, con: sqlite3.Connection, limit: int = 8) -> list[dict[str, Any]]:
    terms = [w.lower() for w in WORD_RE.findall(q) if w.lower() not in STOPWORDS]
    if not terms:
        return []
    fts_q = " OR ".join(f'"{t}"' for t in terms[:8])
    bm25_ranks: dict[str, int] = {}
    try:
        rows = con.execute(
            "SELECT path FROM docs_fts WHERE docs_fts MATCH ? ORDER BY bm25(docs_fts), path LIMIT 40",
            (fts_q,),
        ).fetchall()
        bm25_ranks = {r[0]: i + 1 for i, r in enumerate(rows)}
    except sqlite3.OperationalError:
        bm25_ranks = {}

    qvec = tuple(embed_text(q))
    unpack = _VEC_STRUCT.unpack
    dot = _SUMPROD if _SUMPROD is not None else (lambda a, b: sum(map(operator.mul, a, b)))

    # Stage 1: stream only (path, vec_blob) to avoid loading large JSON `vec` or metadata columns,
    # keeping top-40 via bounded min-heap. Legacy rows with vec_blob IS NULL fall back to JSON `vec`.
    top_heap: list[tuple[float, str]] = []
    for p, blob in con.execute("SELECT path, vec_blob FROM docs WHERE vec_blob IS NOT NULL"):
        if len(blob) != _VEC_STRUCT.size:
            continue
        sc = dot(qvec, unpack(blob))
        if sc <= MIN_COSINE:
            continue
        if len(top_heap) < 40:
            heapq.heappush(top_heap, (sc, p))
        elif sc > top_heap[0][0]:
            heapq.heapreplace(top_heap, (sc, p))

    for p, vec_s in con.execute("SELECT path, vec FROM docs WHERE vec_blob IS NULL"):
        sc = dot(qvec, json.loads(vec_s))
        if sc <= MIN_COSINE:
            continue
        if len(top_heap) < 40:
            heapq.heappush(top_heap, (sc, p))
        elif sc > top_heap[0][0]:
            heapq.heapreplace(top_heap, (sc, p))

    top_vec = sorted(top_heap, key=lambda x: (-x[0], x[1]))
    vec_ranks = {p: i + 1 for i, (_, p) in enumerate(top_vec)}

    candidates = list(set(bm25_ranks) | set(vec_ranks))
    if not candidates:
        return []

    # Stage 2: fetch metadata ONLY for the <=80 RRF candidate documents
    placeholders = ",".join("?" for _ in candidates)
    meta: dict[str, tuple[str, str, float, str]] = {}
    for p, src, title, mtime, snippet in con.execute(
        f"SELECT path, source, title, mtime, snippet FROM docs WHERE path IN ({placeholders})",
        candidates,
    ).fetchall():
        meta[p] = (src, title, mtime, snippet)

    now = time.time()
    rrf_k = 60.0
    scored: list[dict[str, Any]] = []
    for p in candidates:
        info = meta.get(p)
        if info is None:
            continue
        src, title, mtime, snippet = info
        age_days = max(0.0, (now - mtime) / 86400.0)
        recency = 0.85 + 0.15 * math.exp(-age_days / 45.0)
        score = 0.0
        if p in bm25_ranks:
            score += 1.0 / (rrf_k + bm25_ranks[p])
        if p in vec_ranks:
            score += 1.0 / (rrf_k + vec_ranks[p])
        scored.append({
            "path": p,
            "source": src,
            "title": title,
            "score": round(score * recency, 5),
            "snippet": snippet,
        })
    scored.sort(key=lambda x: (-x["score"], x["path"]))
    return scored[:limit]


def default_sources(cwd: Path) -> list[tuple[str, Path]]:
    out: list[tuple[str, Path]] = []
    if (cwd / "docs").is_dir():
        out.append(("repo-docs", cwd / "docs"))
    v = vault_dir()
    if v:
        out.append(("vault", v))
    ledgers = shadibrain_home() / "memory" / "ledgers"
    if ledgers.is_dir():
        out.append(("ledgers", ledgers))
    return out


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="sb_hybrid_memory.py", description="shadibrain hybrid BM25 + vector RRF memory")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_idx = sub.add_parser("index")
    p_idx.add_argument("dirs", nargs="*")
    p_idx.add_argument("--cwd", default=".")
    p_idx.add_argument("--json", action="store_true", dest="as_json")

    p_q = sub.add_parser("query")
    p_q.add_argument("text")
    p_q.add_argument("--limit", type=int, default=6)
    p_q.add_argument("--json", action="store_true", dest="as_json")

    args = ap.parse_args(argv)
    con = open_db()
    try:
        if args.cmd == "index":
            sources = [(Path(d).name, Path(d).resolve()) for d in args.dirs] if args.dirs else default_sources(Path(args.cwd).resolve())
            res = index_dirs(sources, con)
            print(json.dumps(res, indent=2) if args.as_json else f"Memory indexed: {res['indexed']} updated, {res['skipped']} unchanged, {res['total']} total docs")
            return 0

        if args.cmd == "query":
            hits = query_memory(args.text, con, limit=args.limit)
            if args.as_json:
                print(json.dumps(hits, indent=2))
            elif not hits:
                print("No matching memory documents found. Run `shadibrain boost memory index` first.")
            else:
                for h in hits:
                    print(f"[{h['score']:.4f}] {h['title']} ({h['path']})\n  {h['snippet'][:140]}")
            return 0
    finally:
        con.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
