#!/usr/bin/env python3
"""ShadiBrain Booster: Automated Issue/Task Priority Classifier & Local Triage (0 cloud tokens).

Four deterministic zero-token triage engines (with optional local Inkling enrichment):
  1. classify: deterministic P0/P1/P2/P3 issue & task priority classifier with route
     recommendations and numeric queue priorities compatible with `sb_inkling_jobs`.
  2. pre-review: runs anti-slop diff checks (+ optional local Inkling critique) before
     spending paid cloud tokens on full code review.
  3. fuzz: inspects Python/JS/TS function signatures and emits boundary test vectors.
  4. qcache: SQLite semantic repo Q&A cache keyed by (repo, git_tree_hash, query).
"""

from __future__ import annotations

import argparse
import ast
import hashlib
import json
import re
import sqlite3
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import sb_inkling_jobs as inkling_jobs
import sb_shadow_sandbox as shadow_sandbox
from _paths import runtime_dir

# ---------------------------------------------------------------- 1. Issue / Task Priority Classifier

P0_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("security-vuln", re.compile(r"\b(?:cve-\d+|rce|sql\s+injection|xss|ssrf|auth\s+bypass|privilege\s+escalation|secret\s+leak|credential\s+leak|private\s+key)\b", re.IGNORECASE)),
    ("data-loss", re.compile(r"\b(?:data\s+loss|corrupt(?:ion|ed)?\s+(?:db|database|file|state)|delete\s+prod|wipe)\b", re.IGNORECASE)),
    ("critical-outage", re.compile(r"\b(?:p0|sev0|sev1|outage|prod(?:uction)?\s+down|crash(?:es|ing)?\s+on\s+startup|unrecoverable)\b", re.IGNORECASE)),
]

P1_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("ci-or-build-broken", re.compile(r"\b(?:ci\s+fail(?:ing|ed)|broken\s+build|cannot\s+install|publish\s+block|blocker)\b", re.IGNORECASE)),
    ("regression-or-bug", re.compile(r"\b(?:p1|regression|bug|broken|exception|traceback|deadlock|race\s+condition|memory\s+leak|hangs?|timeout)\b", re.IGNORECASE)),
]

P2_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("feature-or-perf", re.compile(r"\b(?:p2|feature|enhancement|support\s+for|refactor|optimize|performance|benchmark|adapter|integrate)\b", re.IGNORECASE)),
]

P3_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("docs-or-chore", re.compile(r"\b(?:p3|typo|readme|docs?|documentation|changelog|chore|comment|formatting|lint\s+nit|rename\s+label)\b", re.IGNORECASE)),
]

LABEL_PRIORITY_HINTS: dict[str, str] = {
    "p0": "P0",
    "critical": "P0",
    "security": "P0",
    "sev0": "P0",
    "p1": "P1",
    "high": "P1",
    "bug": "P1",
    "regression": "P1",
    "p2": "P2",
    "medium": "P2",
    "enhancement": "P2",
    "feature": "P2",
    "p3": "P3",
    "low": "P3",
    "docs": "P3",
    "documentation": "P3",
    "chore": "P3",
}

PRIORITY_META: dict[str, dict[str, Any]] = {
    "P0": {"queuePriority": 10, "recommendedRoute": "audit", "rank": 0},
    "P1": {"queuePriority": 30, "recommendedRoute": "debug", "rank": 1},
    "P2": {"queuePriority": 50, "recommendedRoute": "build", "rank": 2},
    "P3": {"queuePriority": 80, "recommendedRoute": "small-edit", "rank": 3},
}


def classify_task(
    title: str,
    body: str = "",
    labels: list[str] | None = None,
) -> dict[str, Any]:
    """Deterministically classify a task/issue into P0/P1/P2/P3 with signals and route."""
    text = f"{title or ''}\n{body or ''}".strip()
    norm_labels = [str(lb).strip().lower() for lb in (labels or []) if str(lb).strip()]

    signals: list[str] = []
    tier_hits: dict[str, int] = {"P0": 0, "P1": 0, "P2": 0, "P3": 0}

    for lb in norm_labels:
        mapped = LABEL_PRIORITY_HINTS.get(lb)
        if mapped:
            tier_hits[mapped] += 2
            signals.append(f"label:{lb}")

    for tier, rules in (("P0", P0_PATTERNS), ("P1", P1_PATTERNS), ("P2", P2_PATTERNS), ("P3", P3_PATTERNS)):
        for name, pat in rules:
            if pat.search(text):
                tier_hits[tier] += 2 if tier in ("P0", "P1") else 1
                signals.append(f"match:{name}")

    # Precedence: P0 > P1 > P2 > P3; default P2 when unclassified
    chosen = "P2"
    if tier_hits["P0"] > 0:
        chosen = "P0"
    elif tier_hits["P1"] > 0:
        chosen = "P1"
    elif tier_hits["P2"] > 0:
        chosen = "P2"
    elif tier_hits["P3"] > 0:
        chosen = "P3"

    meta = PRIORITY_META[chosen]
    return {
        "title": (title or "").strip()[:140],
        "priority": chosen,
        "queuePriority": meta["queuePriority"],
        "recommendedRoute": meta["recommendedRoute"],
        "score": tier_hits[chosen],
        "signals": signals,
    }


def triage_batch(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Classify and sort a list of {title, body?, labels?, id?} items by severity."""
    results: list[dict[str, Any]] = []
    for idx, item in enumerate(items):
        res = classify_task(
            str(item.get("title") or ""),
            str(item.get("body") or ""),
            item.get("labels") if isinstance(item.get("labels"), list) else None,
        )
        if "id" in item:
            res["id"] = item["id"]
        res["_idx"] = idx
        results.append(res)
    results.sort(key=lambda r: (PRIORITY_META[r["priority"]]["rank"], -r["score"], r["_idx"]))
    for r in results:
        r.pop("_idx", None)
    return results


# ---------------------------------------------------------------- 2. Pre-Review Triage


def pre_review_diff(
    cwd: Path,
    *,
    use_inkling: bool = False,
    diff_text: str | None = None,
) -> dict[str, Any]:
    root = cwd.resolve()
    raw_diff = diff_text
    if raw_diff is None:
        r = subprocess.run(
            ["git", "diff", "HEAD"],
            cwd=str(root),
            capture_output=True,
            text=True,
            timeout=10.0,
            errors="replace",
            check=False,
        )
        raw_diff = r.stdout if r.returncode == 0 else ""
        if not raw_diff.strip():
            r2 = subprocess.run(
                ["git", "diff"],
                cwd=str(root),
                capture_output=True,
                text=True,
                timeout=10.0,
                errors="replace",
                check=False,
            )
            raw_diff = r2.stdout if r2.returncode == 0 else ""

    slop = shadow_sandbox.scan_diff_slop(raw_diff)
    hunks = shadow_sandbox.parse_unified_diff(raw_diff)
    files = sorted({h["file"] for h in hunks if h.get("file")})
    checklist: list[str] = []
    engine = "deterministic"

    for f in slop["findings"][:5]:
        checklist.append(f"[{f['severity']}] {f['file']}:{f['line']} {f['rule']} ({f['detail']})")

    if (
        use_inkling
        and raw_diff.strip()
        and inkling_jobs.inkling_healthy()
        and inkling_jobs.memory_load_pct() < inkling_jobs.MAX_COMMIT_PCT
    ):
        try:
            reply = inkling_jobs.ask_inkling(
                "You are a terse pre-reviewer. Given a git diff, output at most 5 concise bullets of "
                "real bugs, edge cases, or security risks to verify. No filler.",
                raw_diff[:6000],
                max_tokens=320,
            )
            if reply:
                engine = "inkling-local"
                for ln in reply.splitlines():
                    clean = ln.strip().lstrip("-* ").strip()
                    if clean:
                        checklist.append(clean[:160])
        except (RuntimeError, OSError, ValueError):
            engine = "deterministic"

    if not checklist:
        checklist.append("Diff passed deterministic slop gate; verify business logic invariants and edge cases.")

    return {
        "engine": engine,
        "filesChanged": files,
        "slopVerdict": slop["verdict"],
        "checklist": checklist[:8],
    }


# ---------------------------------------------------------------- 3. Fuzz Matrix Generator

TYPE_VECTORS: dict[str, list[Any]] = {
    "str": ["", " ", "a" * 512, "../path/escape", "null\x00byte", "unicode-\u2603-\u00e9", "'; DROP TABLE x;--"],
    "int": [0, -1, 1, -(2**31), 2**31 - 1],
    "float": [0.0, -0.0, 1e-9, float("inf"), float("nan")],
    "bool": [True, False],
    "list": [[], [None], ["dup", "dup"]],
    "dict": [{}, {"": None}],
    "Path": [".", "", "nonexistent_dir/file.txt", "../outside"],
}


def generate_fuzz_matrix(file_path: Path, use_inkling: bool = False) -> dict[str, Any]:
    p = file_path.resolve()
    if not p.is_file():
        return {"ok": False, "error": f"file not found: {p}"}
    text = p.read_text(encoding="utf-8", errors="ignore")
    cases: list[dict[str, Any]] = []

    if p.suffix.lower() == ".py":
        try:
            tree = ast.parse(text)
        except SyntaxError as exc:
            return {"ok": False, "error": str(exc)}
        for node in tree.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and not node.name.startswith("_"):
                arg_cases: dict[str, list[Any]] = {}
                for a in node.args.args:
                    ann = ast.unparse(a.annotation) if a.annotation else "str"
                    base = ann.split("[")[0].split("|")[0].strip()
                    vecs = TYPE_VECTORS.get(base, [None, "", 0])
                    arg_cases[a.arg] = [
                        str(v) if isinstance(v, float) and (v != v or abs(v) == float("inf")) else v
                        for v in vecs[:4]
                    ]
                cases.append({"function": node.name, "line": node.lineno, "edgeVectors": arg_cases})
    else:
        for m in re.finditer(r"(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)", text):
            params = [x.split(":")[0].split("=")[0].strip() for x in m.group(2).split(",") if x.strip()]
            cases.append({"function": m.group(1), "edgeVectors": {pm: [None, "", 0, []] for pm in params}})

    extra_notes = ""
    if (
        use_inkling
        and cases
        and inkling_jobs.inkling_healthy()
        and inkling_jobs.memory_load_pct() < inkling_jobs.MAX_COMMIT_PCT
    ):
        try:
            extra_notes = inkling_jobs.ask_inkling(
                "List 3 concurrency, path-handling, or boundary edge cases for these functions in 3 bullets.",
                json.dumps(cases[:6]),
                max_tokens=200,
            )
        except (RuntimeError, OSError, ValueError):
            extra_notes = ""

    return {"ok": True, "file": p.name, "functions": len(cases), "matrix": cases[:15], "inklingNotes": extra_notes}


# ---------------------------------------------------------------- 4. Semantic Repo Q&A Cache


def qcache_db_path(custom: Path | None = None) -> Path:
    return custom.resolve() if custom else (runtime_dir() / "qcache.sqlite")


def _git_tree_hash(cwd: Path) -> str:
    try:
        r = subprocess.run(
            ["git", "rev-parse", "HEAD^{tree}"],
            cwd=str(cwd),
            capture_output=True,
            text=True,
            timeout=2.0,
            check=False,
        )
        if r.returncode == 0 and r.stdout.strip():
            return r.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return "nogit"
    return "nogit"


def _open_qcache(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(db_path))
    con.execute(
        """CREATE TABLE IF NOT EXISTS qcache (
            cache_key TEXT PRIMARY KEY,
            repo TEXT NOT NULL,
            tree_hash TEXT NOT NULL,
            query_norm TEXT NOT NULL,
            answer TEXT NOT NULL,
            hits INTEGER NOT NULL DEFAULT 0,
            created_at REAL NOT NULL
        )"""
    )
    return con


def _norm_q(q: str) -> str:
    return " ".join(sorted(set(re.findall(r"[a-z0-9_]{2,}", (q or "").lower()))))


def qcache_put(cwd: Path, query: str, answer: str, db_path: Path | None = None) -> dict[str, Any]:
    root = str(cwd.resolve())
    th = _git_tree_hash(cwd)
    qn = _norm_q(query)
    ck = hashlib.sha256(f"{root}|{th}|{qn}".encode()).hexdigest()[:24]
    con = _open_qcache(qcache_db_path(db_path))
    try:
        con.execute(
            "INSERT OR REPLACE INTO qcache (cache_key, repo, tree_hash, query_norm, answer, hits, created_at) "
            "VALUES (?, ?, ?, ?, ?, 0, ?)",
            (ck, root, th, qn, answer, time.time()),
        )
        con.commit()
    finally:
        con.close()
    return {"cached": True, "cacheKey": ck, "treeHash": th}


def qcache_get(cwd: Path, query: str, db_path: Path | None = None) -> dict[str, Any]:
    root = str(cwd.resolve())
    th = _git_tree_hash(cwd)
    qn = _norm_q(query)
    qset = set(qn.split())
    con = _open_qcache(qcache_db_path(db_path))
    try:
        rows = con.execute(
            "SELECT cache_key, query_norm, answer, hits FROM qcache WHERE repo=? AND tree_hash=?",
            (root, th),
        ).fetchall()
        best: tuple[float, str, str, int] | None = None
        for ck, rqn, ans, hits in rows:
            rset = set(rqn.split())
            if not qset or not rset:
                continue
            jac = len(qset & rset) / len(qset | rset)
            if jac >= 0.72 and (best is None or jac > best[0]):
                best = (jac, ck, ans, int(hits))
        if best:
            con.execute("UPDATE qcache SET hits = hits + 1 WHERE cache_key=?", (best[1],))
            con.commit()
            return {
                "hit": True,
                "similarity": round(best[0], 2),
                "cacheKey": best[1],
                "hits": best[3] + 1,
                "answer": best[2],
            }
    finally:
        con.close()
    return {"hit": False}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="sb_inkling_triage.py", description="ShadiBrain issue/task triage, fuzz & QCache")
    sub = ap.add_subparsers(dest="subcmd", required=True)

    p_cl = sub.add_parser("classify", help="Classify an issue/task into P0/P1/P2/P3")
    p_cl.add_argument("--title", required=True)
    p_cl.add_argument("--body", default="")
    p_cl.add_argument("--label", action="append", default=[])
    p_cl.add_argument("--enqueue", action="store_true", help="Also enqueue into sb_inkling_jobs")
    p_cl.add_argument("--db", default="")
    p_cl.add_argument("--json", action="store_true", dest="as_json")

    p_pr = sub.add_parser("pre-review", help="Zero-cloud-token diff triage before full review")
    p_pr.add_argument("--cwd", default=".")
    p_pr.add_argument("--inkling", action="store_true")
    p_pr.add_argument("--json", action="store_true", dest="as_json")

    p_fz = sub.add_parser("fuzz", help="Generate boundary/edge-case test matrix for a file")
    p_fz.add_argument("file")
    p_fz.add_argument("--inkling", action="store_true")
    p_fz.add_argument("--json", action="store_true", dest="as_json")

    p_qc = sub.add_parser("qcache", help="Get/put zero-token semantic repo Q&A cache")
    p_qc.add_argument("action", choices=("get", "put"))
    p_qc.add_argument("--cwd", default=".")
    p_qc.add_argument("--query", required=True)
    p_qc.add_argument("--answer", default="")
    p_qc.add_argument("--db", default="")
    p_qc.add_argument("--json", action="store_true", dest="as_json")

    args = ap.parse_args(argv)

    if args.subcmd == "classify":
        res = classify_task(args.title, args.body, args.label)
        if args.enqueue:
            dbp = Path(args.db) if args.db else None
            job = inkling_jobs.enqueue_job(
                f"triage-{res['recommendedRoute']}",
                {"title": res["title"], "priority": res["priority"], "signals": res["signals"]},
                priority=res["queuePriority"],
                db_path=dbp,
            )
            res["jobId"] = job["id"]
        if args.as_json:
            print(json.dumps(res, indent=2))
        else:
            print(f"[{res['priority']}] route={res['recommendedRoute']} queue={res['queuePriority']} | {res['title']}")
        return 0

    if args.subcmd == "pre-review":
        res = pre_review_diff(Path(args.cwd), use_inkling=args.inkling)
        if args.as_json:
            print(json.dumps(res, indent=2))
        else:
            print(f"Pre-Review ({res['engine']}, slop={res['slopVerdict']}, files={len(res['filesChanged'])}):")
            for c in res["checklist"]:
                print(f"  - {c}")
        return 0

    if args.subcmd == "fuzz":
        res = generate_fuzz_matrix(Path(args.file), use_inkling=args.inkling)
        print(json.dumps(res, indent=2) if args.as_json else f"Fuzz matrix ({res.get('functions', 0)} functions)")
        return 0 if res.get("ok") else 1

    if args.subcmd == "qcache":
        dbp = Path(args.db) if args.db else None
        res = qcache_put(Path(args.cwd), args.query, args.answer, db_path=dbp) if args.action == "put" else qcache_get(Path(args.cwd), args.query, db_path=dbp)
        print(json.dumps(res, indent=2) if args.as_json else (res.get("answer") if res.get("hit") else json.dumps(res)))
        return 0

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
