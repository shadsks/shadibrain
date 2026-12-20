#!/usr/bin/env python3
"""ShadiBrain Booster: Local Asynchronous Task Queue & Inkling Housekeeping (0 cloud tokens).

Provides a persistent SQLite local job queue (`runtime/inkling-queue.sqlite`)
and optional local OpenAI-compatible Inkling LLM housekeeping guarded by a
system memory threshold (<75% RAM load) and `/health` probe:
  - enqueue / list / cancel / drain: priority-ordered local background job queue
  - compile-clips: distills unlinked Markdown clippings into Notes/ShadiBrain/Inbox/
  - commit-draft: drafts a conventional commit message from staged/unstaged git diff
  - status: reports queue depth, RAM load, and optional local Inkling reachability
"""

from __future__ import annotations

import argparse
import ctypes
import json
import os
import re
import sqlite3
import subprocess
import sys
import urllib.error
import urllib.request
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from _paths import runtime_dir, vault_dir

DEFAULT_INKLING_URL = "http://127.0.0.1:18931"
MAX_COMMIT_PCT = 75.0
VALID_STATUSES = ("pending", "running", "done", "failed", "skipped", "cancelled")

JobHandler = Callable[[dict[str, Any]], Any]


def inkling_base_url() -> str:
    return (os.environ.get("SHADIBRAIN_INKLING_URL", "").strip() or DEFAULT_INKLING_URL).rstrip("/")


def queue_db_path(custom: Path | None = None) -> Path:
    return custom.resolve() if custom else (runtime_dir() / "inkling-queue.sqlite")


def inkling_api_key(key_file: Path | None = None) -> str:
    env_key = os.environ.get("SHADIBRAIN_INKLING_KEY", "").strip()
    if env_key:
        return env_key
    kf = key_file or (runtime_dir() / "inkling-state" / "api-key")
    try:
        return kf.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def memory_load_pct() -> float:
    """Return current system memory load percentage (Windows & Linux; 0.0 fallback)."""
    if os.name == "nt":
        try:
            class MEMORYSTATUSEX(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            st = MEMORYSTATUSEX()
            st.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(st)):
                if st.ullTotalPageFile:
                    used = st.ullTotalPageFile - st.ullAvailPageFile
                    return round((used / st.ullTotalPageFile) * 100.0, 1)
                return float(st.dwMemoryLoad)
        except (OSError, AttributeError):
            return 0.0
        return 0.0

    meminfo = Path("/proc/meminfo")
    if meminfo.is_file():
        try:
            vals: dict[str, int] = {}
            for ln in meminfo.read_text(encoding="utf-8", errors="ignore").splitlines():
                parts = ln.split(":")
                if len(parts) == 2:
                    num = parts[1].strip().split()[0]
                    if num.isdigit():
                        vals[parts[0].strip()] = int(num)
            total = vals.get("MemTotal", 0)
            avail = vals.get("MemAvailable", vals.get("MemFree", 0))
            if total > 0:
                return round(((total - avail) / total) * 100.0, 1)
        except (OSError, ValueError):
            return 0.0
    return 0.0


def inkling_healthy(base_url: str | None = None, timeout: float = 2.0) -> bool:
    url = (base_url or inkling_base_url()).rstrip("/")
    try:
        with urllib.request.urlopen(f"{url}/health", timeout=timeout) as resp:
            return resp.status == 200
    except (OSError, urllib.error.URLError, ValueError):
        return False


def ask_inkling(
    system: str,
    user: str,
    *,
    max_tokens: int = 512,
    base_url: str | None = None,
    max_ram_pct: float = MAX_COMMIT_PCT,
) -> str:
    commit = memory_load_pct()
    if commit >= max_ram_pct:
        raise RuntimeError(f"Refused: memory load {commit}% >= {max_ram_pct}%")
    url = (base_url or inkling_base_url()).rstrip("/")
    if not inkling_healthy(url):
        raise RuntimeError(f"Local Inkling server not reachable at {url}")
    key = inkling_api_key()
    body = json.dumps({
        "model": "inkling",
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": user},
        ],
        "max_tokens": max_tokens,
        "temperature": 0.2,
    }).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if key:
        headers["Authorization"] = f"Bearer {key}"
    req = urllib.request.Request(f"{url}/v1/chat/completions", data=body, headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=90.0) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    return str(data["choices"][0]["message"]["content"]).strip()


# ---------------------------------------------------------------- SQLite Async Task Queue


def _open_queue(db_path: Path | None = None) -> sqlite3.Connection:
    p = queue_db_path(db_path)
    p.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(p))
    con.execute(
        """CREATE TABLE IF NOT EXISTS jobs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            kind TEXT NOT NULL,
            priority INTEGER NOT NULL DEFAULT 50,
            payload TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            result TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )"""
    )
    return con


def _row_to_job(row: tuple[Any, ...]) -> dict[str, Any]:
    try:
        payload = json.loads(row[3])
    except ValueError:
        payload = {}
    return {
        "id": row[0],
        "kind": row[1],
        "priority": row[2],
        "payload": payload,
        "status": row[4],
        "result": row[5],
        "createdAt": row[6],
        "updatedAt": row[7],
    }


def enqueue_job(
    kind: str,
    payload: dict[str, Any] | None = None,
    *,
    priority: int = 50,
    db_path: Path | None = None,
) -> dict[str, Any]:
    clean_kind = re.sub(r"[^a-zA-Z0-9._-]", "-", str(kind or "").strip())[:48]
    if not clean_kind:
        raise ValueError("Job kind must be non-empty")
    prio = max(0, min(100, int(priority)))
    now = datetime.now(UTC).isoformat()
    con = _open_queue(db_path)
    try:
        cur = con.execute(
            "INSERT INTO jobs (kind, priority, payload, status, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?)",
            (clean_kind, prio, json.dumps(payload or {}), now, now),
        )
        jid = int(cur.lastrowid or 0)
        con.commit()
        row = con.execute(
            "SELECT id, kind, priority, payload, status, result, created_at, updated_at FROM jobs WHERE id = ?",
            (jid,),
        ).fetchone()
    finally:
        con.close()
    assert row is not None
    return _row_to_job(row)


def get_job(job_id: int, db_path: Path | None = None) -> dict[str, Any] | None:
    con = _open_queue(db_path)
    try:
        row = con.execute(
            "SELECT id, kind, priority, payload, status, result, created_at, updated_at FROM jobs WHERE id = ?",
            (int(job_id),),
        ).fetchone()
    finally:
        con.close()
    return _row_to_job(row) if row else None


def list_jobs(
    *,
    status: str | None = None,
    limit: int = 30,
    db_path: Path | None = None,
) -> list[dict[str, Any]]:
    cap = max(1, min(200, int(limit)))
    con = _open_queue(db_path)
    try:
        if status:
            rows = con.execute(
                "SELECT id, kind, priority, payload, status, result, created_at, updated_at "
                "FROM jobs WHERE status = ? ORDER BY priority ASC, id ASC LIMIT ?",
                (status, cap),
            ).fetchall()
        else:
            rows = con.execute(
                "SELECT id, kind, priority, payload, status, result, created_at, updated_at "
                "FROM jobs ORDER BY priority ASC, id ASC LIMIT ?",
                (cap,),
            ).fetchall()
    finally:
        con.close()
    return [_row_to_job(r) for r in rows]


def cancel_job(job_id: int, db_path: Path | None = None) -> dict[str, Any]:
    now = datetime.now(UTC).isoformat()
    con = _open_queue(db_path)
    try:
        cur = con.execute(
            "UPDATE jobs SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'pending'",
            (now, int(job_id)),
        )
        con.commit()
        changed = cur.rowcount > 0
    finally:
        con.close()
    return {"id": int(job_id), "cancelled": changed}


def claim_next_job(db_path: Path | None = None) -> dict[str, Any] | None:
    """Atomically claim the highest-priority pending job for execution."""
    now = datetime.now(UTC).isoformat()
    con = _open_queue(db_path)
    try:
        con.execute("BEGIN IMMEDIATE")
        row = con.execute(
            "SELECT id, kind, priority, payload, status, result, created_at, updated_at "
            "FROM jobs WHERE status = 'pending' ORDER BY priority ASC, id ASC LIMIT 1"
        ).fetchone()
        if not row:
            con.rollback()
            return None
        jid = row[0]
        con.execute("UPDATE jobs SET status = 'running', updated_at = ? WHERE id = ?", (now, jid))
        con.commit()
        updated = con.execute(
            "SELECT id, kind, priority, payload, status, result, created_at, updated_at FROM jobs WHERE id = ?",
            (jid,),
        ).fetchone()
    finally:
        con.close()
    return _row_to_job(updated) if updated else None


def complete_job(
    job_id: int,
    status: str,
    result: str = "",
    *,
    db_path: Path | None = None,
) -> dict[str, Any]:
    if status not in VALID_STATUSES:
        raise ValueError(f"Invalid job status: {status}")
    now = datetime.now(UTC).isoformat()
    con = _open_queue(db_path)
    try:
        con.execute(
            "UPDATE jobs SET status = ?, result = ?, updated_at = ? WHERE id = ?",
            (status, str(result)[:600], now, int(job_id)),
        )
        con.commit()
    finally:
        con.close()
    return {"id": int(job_id), "status": status, "result": str(result)[:600]}


def queue_counts(db_path: Path | None = None) -> dict[str, int]:
    counts = {s: 0 for s in VALID_STATUSES}
    con = _open_queue(db_path)
    try:
        for st, cnt in con.execute("SELECT status, COUNT(*) FROM jobs GROUP BY status").fetchall():
            counts[str(st)] = int(cnt)
    finally:
        con.close()
    return counts


# ---------------------------------------------------------------- Housekeeping Jobs


def find_uncompiled_clips(vault: Path | None) -> list[Path]:
    if vault is None or not vault.is_dir():
        return []
    clips_dir = vault / "Clippings"
    notes_dir = vault / "Notes"
    if not clips_dir.is_dir():
        return []
    linked: set[str] = set()
    if notes_dir.is_dir():
        for p in notes_dir.rglob("*.md"):
            try:
                txt = p.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            for m in re.finditer(r"\[\[([^\]|#\r\n]+)", txt):
                base = m.group(1).strip().replace("\\", "/").split("/")[-1]
                linked.add(re.sub(r"\.md$", "", base, flags=re.IGNORECASE).lower())
    return [c for c in sorted(clips_dir.rglob("*.md")) if c.stem.lower() not in linked]


def compile_clips(vault: Path | None, limit: int = 3, dry_run: bool = False) -> list[dict[str, Any]]:
    if vault is None:
        return []
    clips = find_uncompiled_clips(vault)[: max(1, int(limit))]
    results: list[dict[str, Any]] = []
    inbox = vault / "Notes" / "ShadiBrain" / "Inbox"
    for clip in clips:
        out_path = inbox / f"{clip.stem}.md"
        if dry_run:
            results.append({"clip": clip.name, "target": str(out_path), "status": "dry-run"})
            continue
        raw = clip.read_text(encoding="utf-8", errors="ignore")[:8000]
        summary = ask_inkling(
            "Distill the clipping into 5-8 concise bullet takeaways (no em dashes, no filler). Keep concrete facts, tools, and caveats.",
            f"Title: {clip.stem}\n\n{raw}",
            max_tokens=450,
        )
        inbox.mkdir(parents=True, exist_ok=True)
        note = (
            "---\ncategories:\n  - \"[[ShadiBrain]]\"\ncompiled_by: local-inkling\n"
            f"date: {datetime.now(UTC).strftime('%Y-%m-%d')}\n---\n"
            f"# {clip.stem}\n\nSource: [[Clippings/{clip.stem}]]\n\n{summary}\n"
        )
        out_path.write_text(note, encoding="utf-8", newline="\n")
        results.append({"clip": clip.name, "target": str(out_path), "status": "compiled"})
    return results


def draft_commit(cwd: Path) -> str:
    r = subprocess.run(
        ["git", "diff", "--cached"],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        timeout=5.0,
        errors="replace",
        check=False,
    )
    diff = r.stdout.strip()
    if not diff:
        r2 = subprocess.run(
            ["git", "diff"],
            cwd=str(cwd),
            capture_output=True,
            text=True,
            timeout=5.0,
            errors="replace",
            check=False,
        )
        diff = r2.stdout.strip()
    if not diff:
        return "No git diff to summarize."
    return ask_inkling(
        "Write one conventional commit subject line (<=72 chars) followed by 2-4 concise bullet points summarizing the diff. No em dashes.",
        diff[:9000],
        max_tokens=220,
    )


def drain_queue(
    *,
    max_jobs: int = 3,
    force: bool = False,
    max_ram_pct: float = MAX_COMMIT_PCT,
    dry_run: bool = False,
    db_path: Path | None = None,
    handlers: dict[str, JobHandler] | None = None,
    ram_reader: Callable[[], float] | None = None,
) -> dict[str, Any]:
    """Drain up to `max_jobs` pending jobs in priority order."""
    commit = (ram_reader or memory_load_pct)()
    if not force and commit >= max_ram_pct:
        return {
            "drained": 0,
            "memoryPct": commit,
            "skippedReason": f"memory load {commit}% >= {max_ram_pct}%",
            "jobs": [],
        }

    custom = handlers or {}
    ran: list[dict[str, Any]] = []
    for _ in range(max(1, int(max_jobs))):
        job = claim_next_job(db_path=db_path)
        if not job:
            break
        jid = int(job["id"])
        kind = str(job["kind"])
        payload = job["payload"] if isinstance(job["payload"], dict) else {}
        status = "done"
        result_txt = ""
        try:
            if kind in custom:
                out = custom[kind](payload)
                result_txt = out if isinstance(out, str) else json.dumps(out)
            elif kind == "echo":
                result_txt = json.dumps(payload)
            elif kind == "compile-clips":
                v = Path(payload["vault"]) if payload.get("vault") else vault_dir()
                res = compile_clips(v, limit=int(payload.get("limit", 3)), dry_run=dry_run or bool(payload.get("dryRun", False)))
                result_txt = json.dumps(res)[:500]
            elif kind == "commit-draft":
                result_txt = "dry-run" if dry_run else draft_commit(Path(payload.get("cwd", ".")))[:500]
            else:
                status = "skipped"
                result_txt = f"unknown job kind: {kind}"
        except (RuntimeError, OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
            status = "failed"
            result_txt = str(exc)[:300]
        complete_job(jid, status, result_txt, db_path=db_path)
        ran.append({"id": jid, "kind": kind, "priority": job["priority"], "status": status, "result": result_txt})

    return {"drained": len(ran), "memoryPct": commit, "jobs": ran}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="sb_inkling_jobs.py", description="ShadiBrain local async task queue & Inkling jobs")
    sub = ap.add_subparsers(dest="subcmd", required=True)

    p_st = sub.add_parser("status", help="Show queue counts, memory load, and optional Inkling reachability")
    p_st.add_argument("--db", default="")
    p_st.add_argument("--json", action="store_true", dest="as_json")

    p_enq = sub.add_parser("enqueue", help="Enqueue a local background job")
    p_enq.add_argument("--kind", required=True)
    p_enq.add_argument("--priority", type=int, default=50)
    p_enq.add_argument("--payload", default="{}")
    p_enq.add_argument("--db", default="")
    p_enq.add_argument("--json", action="store_true", dest="as_json")

    p_ls = sub.add_parser("list", help="List queued jobs")
    p_ls.add_argument("--status", default="")
    p_ls.add_argument("--limit", type=int, default=30)
    p_ls.add_argument("--db", default="")
    p_ls.add_argument("--json", action="store_true", dest="as_json")

    p_cn = sub.add_parser("cancel", help="Cancel a pending job by ID")
    p_cn.add_argument("id", type=int)
    p_cn.add_argument("--db", default="")

    p_dr = sub.add_parser("drain", help="Drain pending jobs in priority order")
    p_dr.add_argument("--max-jobs", type=int, default=3)
    p_dr.add_argument("--force", action="store_true")
    p_dr.add_argument("--dry-run", action="store_true")
    p_dr.add_argument("--db", default="")
    p_dr.add_argument("--json", action="store_true", dest="as_json")

    p_cc = sub.add_parser("compile-clips", help="Compile unlinked vault clippings via local Inkling")
    p_cc.add_argument("--vault", default="")
    p_cc.add_argument("--limit", type=int, default=3)
    p_cc.add_argument("--dry-run", action="store_true")

    p_cm = sub.add_parser("commit-draft", help="Draft conventional commit message via local Inkling")
    p_cm.add_argument("--cwd", default=".")

    args = ap.parse_args(argv)
    dbp = Path(args.db) if getattr(args, "db", "") else None

    if args.subcmd == "status":
        v = vault_dir()
        mem = memory_load_pct()
        reachable = inkling_healthy()
        data = {
            "inklingUrl": inkling_base_url(),
            "inklingReachable": reachable,
            "memoryLoadPct": mem,
            "safeToRun": mem < MAX_COMMIT_PCT,
            "queueCounts": queue_counts(dbp),
            "uncompiledClips": len(find_uncompiled_clips(v)),
        }
        print(json.dumps(data, indent=2))
        return 0

    if args.subcmd == "enqueue":
        job = enqueue_job(args.kind, json.loads(args.payload), priority=args.priority, db_path=dbp)
        print(json.dumps(job, indent=2))
        return 0

    if args.subcmd == "list":
        jobs = list_jobs(status=args.status or None, limit=args.limit, db_path=dbp)
        print(json.dumps(jobs, indent=2))
        return 0

    if args.subcmd == "cancel":
        print(json.dumps(cancel_job(args.id, db_path=dbp), indent=2))
        return 0

    if args.subcmd == "drain":
        res = drain_queue(max_jobs=args.max_jobs, force=args.force, dry_run=args.dry_run, db_path=dbp)
        print(json.dumps(res, indent=2))
        return 0

    if args.subcmd == "compile-clips":
        v = Path(args.vault) if args.vault else vault_dir()
        print(json.dumps(compile_clips(v, limit=args.limit, dry_run=args.dry_run), indent=2))
        return 0

    if args.subcmd == "commit-draft":
        print(draft_commit(Path(args.cwd)))
        return 0

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
