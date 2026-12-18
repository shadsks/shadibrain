#!/usr/bin/env python3
"""ShadiBrain Booster: Periodic Drift, Budget, and Repo-Health Nervous System (0 tokens).

Runs fast, deterministic zero-token orchestration ticks across ShadiBrain's local
subsystems (git repo health, always-loaded context budget, hybrid memory index,
incremental symbol graph, empirical bandit router, and optional prompt-cache guard)
and persists atomic snapshots to <shadibrain_home>/runtime/nervous-state.json.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import threading
import time
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from _paths import claude_dir, load_config, runtime_dir


def nervous_state_path(path: Path | None = None) -> Path:
    return path if path is not None else runtime_dir() / "nervous-state.json"


def _atomic_write_json(target: Path, data: dict[str, Any]) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f"{target.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    tmp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    try:
        os.replace(tmp, target)
    except OSError:
        tmp.unlink(missing_ok=True)
        raise


def _read_json(path: Path, default: Any = None) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return default


def inspect_repo_health(cwd: Path) -> dict[str, Any]:
    root = cwd.resolve()
    if not (root / ".git").exists():
        return {
            "isGitRepo": False,
            "path": str(root),
            "branch": "",
            "dirtyFiles": 0,
            "stagedFiles": 0,
            "untrackedFiles": 0,
        }
    branch = ""
    rb = subprocess.run(
        ["git", "rev-parse", "--abbrev-ref", "HEAD"],
        cwd=str(root),
        capture_output=True,
        text=True,
        timeout=3.0,
        errors="replace",
        check=False,
    )
    if rb.returncode == 0:
        branch = rb.stdout.strip()

    rs = subprocess.run(
        ["git", "status", "--porcelain"],
        cwd=str(root),
        capture_output=True,
        text=True,
        timeout=4.0,
        errors="replace",
        check=False,
    )
    dirty = 0
    staged = 0
    untracked = 0
    if rs.returncode == 0:
        for line in rs.stdout.splitlines():
            if len(line) < 2:
                continue
            x, y = line[0], line[1]
            if x == "?" and y == "?":
                untracked += 1
            else:
                if x not in (" ", "?"):
                    staged += 1
                if y not in (" ", "?"):
                    dirty += 1
    return {
        "isGitRepo": True,
        "path": str(root),
        "branch": branch,
        "dirtyFiles": dirty + staged + untracked,
        "stagedFiles": staged,
        "untrackedFiles": untracked,
    }


def inspect_budget_health(cwd: Path, claude_root: Path | None = None) -> dict[str, Any]:
    cdir = claude_root if claude_root is not None else claude_dir()
    candidates: list[Path] = [cdir / "CLAUDE.md"]
    rules_dir = cdir / "rules"
    if rules_dir.is_dir():
        candidates.extend(sorted(rules_dir.glob("*.md")))
    proj_claude = cwd.resolve() / "CLAUDE.md"
    if proj_claude.is_file() and proj_claude.resolve() != (cdir / "CLAUDE.md").resolve():
        candidates.append(proj_claude)

    total_chars = 0
    checked: list[str] = []
    for fpath in candidates:
        if not fpath.is_file():
            continue
        try:
            text = fpath.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        total_chars += len(text)
        checked.append(fpath.name)

    cfg = load_config()
    budgets = cfg.get("budgets") if isinstance(cfg.get("budgets"), dict) else {}
    return {
        "alwaysLoadedChars": total_chars,
        "estAlwaysTokens": (total_chars + 3) // 4 if total_chars else 0,
        "filesChecked": checked,
        "warnCapChars": int(budgets.get("alwaysLoadedWarnChars") or 12000),
        "failCapChars": int(budgets.get("alwaysLoadedFailChars") or 20000),
    }


def inspect_memory_health(
    cwd: Path,
    *,
    refresh: bool = True,
    stale_days: int = 30,
    now_ts: float | None = None,
) -> dict[str, Any]:
    import sb_hybrid_memory as hybrid_memory

    now = time.time() if now_ts is None else float(now_ts)
    cutoff = now - max(1, int(stale_days)) * 86400.0
    con = hybrid_memory.open_db()
    try:
        idx_info: dict[str, Any] = {"skipped": True}
        if refresh:
            sources = hybrid_memory.default_sources(cwd.resolve())
            idx_info = hybrid_memory.index_dirs(sources, con) if sources else {"indexed": 0, "skipped": 0}
        total_docs = con.execute("SELECT COUNT(*) FROM docs").fetchone()[0]
        stale_count = con.execute("SELECT COUNT(*) FROM docs WHERE mtime < ?", (cutoff,)).fetchone()[0]
        return {
            "index": idx_info,
            "totalDocs": int(total_docs),
            "staleCount": int(stale_count),
            "staleDays": int(stale_days),
        }
    finally:
        con.close()


def inspect_symbol_graph(cwd: Path, *, refresh: bool = True) -> dict[str, Any]:
    import sb_graph_daemon as graph_daemon

    root = cwd.resolve()
    update_info: dict[str, Any] = {"skipped": True}
    if refresh and root.is_dir():
        conn = graph_daemon.open_db()
        try:
            update_info = graph_daemon.index_repo(root, conn, run_graphify=False)
        finally:
            conn.close()
    stats = graph_daemon.index_stats()
    return {
        "update": update_info,
        "repos": int(stats.get("repos", 0)),
        "files": int(stats.get("files", 0)),
        "symbols": int(stats.get("symbols", 0)),
        "edges": int(stats.get("edges", 0)),
    }


def inspect_bandit_health() -> dict[str, Any]:
    import sb_bandit_router as bandit_router

    lb = bandit_router.leaderboard()
    routes = lb.get("routes") if isinstance(lb, dict) and isinstance(lb.get("routes"), dict) else lb
    if not isinstance(routes, dict):
        routes = {}
    reordered: list[str] = []
    total_samples = 0
    for rname, info in routes.items():
        if not isinstance(info, dict):
            continue
        if info.get("reordered"):
            reordered.append(str(rname))
        for arm in info.get("arms") or []:
            if isinstance(arm, dict):
                total_samples += int(arm.get("samples") or arm.get("pulls") or 0)
    return {
        "routesTracked": len(routes),
        "reorderedRoutes": sorted(reordered),
        "totalSamples": total_samples,
    }


def run_tick(
    cwd: Path | None = None,
    *,
    refresh_memory: bool = True,
    refresh_symbols: bool = True,
    check_cache: bool = False,
    stale_days: int = 30,
    write_state: bool = True,
    state_path: Path | None = None,
    claude_root: Path | None = None,
    now_ts: float | None = None,
) -> dict[str, Any]:
    """Run one deterministic zero-token health, drift, and budget tick."""
    t0 = time.perf_counter()
    target_cwd = (cwd or Path.cwd()).resolve()
    ts = time.time() if now_ts is None else float(now_ts)

    repo = inspect_repo_health(target_cwd)
    budget = inspect_budget_health(target_cwd, claude_root=claude_root)
    memory = inspect_memory_health(target_cwd, refresh=refresh_memory, stale_days=stale_days, now_ts=ts)
    symbols = inspect_symbol_graph(target_cwd, refresh=refresh_symbols)
    bandit = inspect_bandit_health()

    cache_info: dict[str, Any] = {"skipped": True}
    if check_cache:
        import sb_cache_guard as cache_guard

        cache_info = cache_guard.audit_prefix_stability()

    prev = _read_json(nervous_state_path(state_path), {})
    prev_ticks = int(prev.get("tickCount") or 0) if isinstance(prev, dict) else 0

    state: dict[str, Any] = {
        "version": "v1",
        "tickCount": prev_ticks + 1,
        "generatedAt": datetime.fromtimestamp(ts, tz=UTC).isoformat(),
        "timestamp": ts,
        "tickMs": round((time.perf_counter() - t0) * 1000.0, 2),
        "repo": repo,
        "budget": budget,
        "memory": memory,
        "symbols": symbols,
        "bandit": bandit,
        "cache": cache_info,
    }

    if write_state:
        _atomic_write_json(nervous_state_path(state_path), state)
    return state


def run_daemon(
    cwd: Path | None = None,
    *,
    interval: float = 60.0,
    max_ticks: int = 0,
    memory_every: int = 5,
    symbols_every: int = 1,
    state_path: Path | None = None,
    claude_root: Path | None = None,
    sleep_fn: Callable[[float], None] = time.sleep,
    clock_fn: Callable[[], float] = time.time,
) -> list[dict[str, Any]]:
    """Run periodic ticks at configured cadence until max_ticks (0 = run forever)."""
    history: list[dict[str, Any]] = []
    mem_mod = max(1, int(memory_every))
    sym_mod = max(1, int(symbols_every))
    tick = 0
    while True:
        st = run_tick(
            cwd=cwd,
            refresh_memory=(tick % mem_mod == 0),
            refresh_symbols=(tick % sym_mod == 0),
            write_state=True,
            state_path=state_path,
            claude_root=claude_root,
            now_ts=clock_fn(),
        )
        history.append(st)
        tick += 1
        if max_ticks > 0 and tick >= max_ticks:
            break
        sleep_fn(max(0.01, float(interval)))
    return history


def read_status(state_path: Path | None = None) -> dict[str, Any]:
    p = nervous_state_path(state_path)
    data = _read_json(p)
    if not isinstance(data, dict):
        return {"ok": False, "statePath": str(p), "message": "no nervous-state.json recorded yet"}
    return {"ok": True, "statePath": str(p), "state": data}


def _build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        prog="sb_nervous_system.py",
        description="ShadiBrain zero-token periodic drift, budget, and repo-health tick engine",
    )
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_tick = sub.add_parser("tick", help="Run one zero-token health and drift tick")
    p_tick.add_argument("--cwd", default=".")
    p_tick.add_argument("--no-memory", action="store_true")
    p_tick.add_argument("--no-symbols", action="store_true")
    p_tick.add_argument("--check-cache", action="store_true")
    p_tick.add_argument("--stale-days", type=int, default=30)
    p_tick.add_argument("--json", action="store_true", dest="as_json")

    p_st = sub.add_parser("status", help="Show last recorded nervous system snapshot")
    p_st.add_argument("--json", action="store_true", dest="as_json")

    p_d = sub.add_parser("daemon", help="Run periodic tick loop")
    p_d.add_argument("--cwd", default=".")
    p_d.add_argument("--interval", type=float, default=60.0)
    p_d.add_argument("--max-ticks", type=int, default=0)
    p_d.add_argument("--memory-every", type=int, default=5)
    p_d.add_argument("--symbols-every", type=int, default=1)
    p_d.add_argument("--json", action="store_true", dest="as_json")

    return ap


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    if args.cmd == "tick":
        st = run_tick(
            cwd=Path(args.cwd),
            refresh_memory=not args.no_memory,
            refresh_symbols=not args.no_symbols,
            check_cache=args.check_cache,
            stale_days=args.stale_days,
        )
        if args.as_json:
            print(json.dumps(st, indent=2))
        else:
            print(
                f"Nervous tick #{st['tickCount']} ({st['tickMs']}ms): "
                f"dirty={st['repo']['dirtyFiles']}, budget={st['budget']['alwaysLoadedChars']} chars, "
                f"mem={st['memory']['totalDocs']} docs ({st['memory']['staleCount']} stale), "
                f"syms={st['symbols']['symbols']}, routes={st['bandit']['routesTracked']}"
            )
        return 0

    if args.cmd == "status":
        res = read_status()
        if args.as_json:
            print(json.dumps(res, indent=2))
        elif not res["ok"]:
            print(res["message"])
            return 1
        else:
            st = res["state"]
            print(
                f"Last tick #{st.get('tickCount', 0)} at {st.get('generatedAt', '?')} "
                f"(dirty={st.get('repo', {}).get('dirtyFiles', 0)}, "
                f"budget={st.get('budget', {}).get('alwaysLoadedChars', 0)} chars)"
            )
        return 0

    if args.cmd == "daemon":
        hist = run_daemon(
            cwd=Path(args.cwd),
            interval=args.interval,
            max_ticks=args.max_ticks,
            memory_every=args.memory_every,
            symbols_every=args.symbols_every,
        )
        if args.as_json:
            print(json.dumps({"ticks": len(hist), "last": hist[-1] if hist else None}, indent=2))
        return 0

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
