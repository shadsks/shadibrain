#!/usr/bin/env python3
"""ShadiBrain Booster: Periodic Drift, Budget, and Repo-Health Nervous System (0 tokens).

Runs fast, deterministic zero-token orchestration ticks across ShadiBrain's local
subsystems (git repo health, always-loaded context budget, hybrid memory index,
incremental symbol graph, empirical bandit router, and optional prompt-cache guard),
evaluates configurable alert thresholds with quiet-mode exponential backoff, and
persists atomic snapshots to <shadibrain_home>/runtime/nervous-state.json.
"""

from __future__ import annotations

import argparse
import json
import math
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

DEFAULT_THRESHOLDS: dict[str, float] = {
    "dirtyFilesWarn": 25,
    "dirtyFilesCritical": 100,
    "staleDocsWarn": 10,
    "budgetWarnChars": 12000,
    "budgetFailChars": 20000,
    "tickWarnMs": 2000.0,
    "quietCooldownSec": 300.0,
    "backoffFactor": 2.0,
    "maxBackoffSec": 3600.0,
}

SEVERITY_RANK = {"info": 1, "warn": 2, "critical": 3}


def nervous_state_path(path: Path | None = None) -> Path:
    return path if path is not None else runtime_dir() / "nervous-state.json"


def backoff_state_path(path: Path | None = None) -> Path:
    return path if path is not None else runtime_dir() / "nervous-alerts.json"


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


def _safe_num(value: Any, fallback: float, lo: float = 0.0) -> float:
    try:
        num = float(value)
    except (TypeError, ValueError):
        return fallback
    if math.isnan(num) or math.isinf(num) or num < lo:
        return fallback
    return num


def resolve_thresholds(overrides: dict[str, Any] | None = None) -> dict[str, float]:
    """Merge default thresholds, shadibrain.config.json settings, and caller overrides."""
    merged = dict(DEFAULT_THRESHOLDS)
    cfg = load_config()
    budgets = cfg.get("budgets") if isinstance(cfg.get("budgets"), dict) else {}
    if "alwaysLoadedWarnChars" in budgets:
        merged["budgetWarnChars"] = _safe_num(budgets["alwaysLoadedWarnChars"], merged["budgetWarnChars"], lo=1.0)
    if "alwaysLoadedFailChars" in budgets:
        merged["budgetFailChars"] = _safe_num(budgets["alwaysLoadedFailChars"], merged["budgetFailChars"], lo=1.0)

    nervous_cfg = cfg.get("nervous") if isinstance(cfg.get("nervous"), dict) else {}
    cfg_limits = nervous_cfg.get("thresholds") if isinstance(nervous_cfg.get("thresholds"), dict) else {}

    for src in (cfg_limits, overrides or {}):
        if not isinstance(src, dict):
            continue
        for key, default_val in DEFAULT_THRESHOLDS.items():
            if key in src:
                min_bound = 1.0 if key == "backoffFactor" else 0.0
                merged[key] = _safe_num(src[key], default_val, lo=min_bound)

    merged["budgetFailChars"] = max(merged["budgetFailChars"], merged["budgetWarnChars"])
    merged["dirtyFilesCritical"] = max(merged["dirtyFilesCritical"], merged["dirtyFilesWarn"])
    merged["maxBackoffSec"] = max(merged["maxBackoffSec"], merged["quietCooldownSec"])
    return merged


def evaluate_alerts(metrics: dict[str, Any], thresholds: dict[str, float]) -> list[dict[str, Any]]:
    """Evaluate tick metrics against configured thresholds and return structured alerts."""
    alerts: list[dict[str, Any]] = []

    repo = metrics.get("repo") or {}
    dirty = int(repo.get("dirtyFiles") or 0)
    if dirty >= thresholds["dirtyFilesCritical"] and thresholds["dirtyFilesCritical"] > 0:
        alerts.append({
            "code": "repo_dirty",
            "severity": "critical",
            "value": dirty,
            "threshold": int(thresholds["dirtyFilesCritical"]),
            "message": f"Repo has {dirty} uncommitted files (>= critical threshold {int(thresholds['dirtyFilesCritical'])}).",
        })
    elif dirty >= thresholds["dirtyFilesWarn"] and thresholds["dirtyFilesWarn"] > 0:
        alerts.append({
            "code": "repo_dirty",
            "severity": "warn",
            "value": dirty,
            "threshold": int(thresholds["dirtyFilesWarn"]),
            "message": f"Repo has {dirty} uncommitted files (>= warn threshold {int(thresholds['dirtyFilesWarn'])}).",
        })

    budget = metrics.get("budget") or {}
    chars = int(budget.get("alwaysLoadedChars") or 0)
    if chars >= thresholds["budgetFailChars"] and thresholds["budgetFailChars"] > 0:
        alerts.append({
            "code": "budget_overflow",
            "severity": "critical",
            "value": chars,
            "threshold": int(thresholds["budgetFailChars"]),
            "message": f"Always-loaded context is {chars} chars (>= fail cap {int(thresholds['budgetFailChars'])}).",
        })
    elif chars >= thresholds["budgetWarnChars"] and thresholds["budgetWarnChars"] > 0:
        alerts.append({
            "code": "budget_overflow",
            "severity": "warn",
            "value": chars,
            "threshold": int(thresholds["budgetWarnChars"]),
            "message": f"Always-loaded context is {chars} chars (>= warn cap {int(thresholds['budgetWarnChars'])}).",
        })

    memory = metrics.get("memory") or {}
    stale = int(memory.get("staleCount") or 0)
    if stale >= thresholds["staleDocsWarn"] and thresholds["staleDocsWarn"] > 0:
        alerts.append({
            "code": "memory_stale",
            "severity": "warn",
            "value": stale,
            "threshold": int(thresholds["staleDocsWarn"]),
            "message": f"Memory index holds {stale} stale docs (>= {int(thresholds['staleDocsWarn'])}).",
        })

    cache = metrics.get("cache") or {}
    if cache.get("allStable") is False:
        alerts.append({
            "code": "cache_unstable",
            "severity": "critical",
            "value": False,
            "threshold": True,
            "message": "Prompt-cache prefix stability check failed (non-deterministic hook output).",
        })

    tick_ms = float(metrics.get("tickMs") or 0.0)
    if tick_ms >= thresholds["tickWarnMs"] and thresholds["tickWarnMs"] > 0:
        alerts.append({
            "code": "tick_slow",
            "severity": "warn",
            "value": round(tick_ms, 2),
            "threshold": thresholds["tickWarnMs"],
            "message": f"Nervous tick took {tick_ms:.1f}ms (>= {thresholds['tickWarnMs']:.1f}ms).",
        })

    return alerts


def apply_alert_backoff(
    alerts: list[dict[str, Any]],
    thresholds: dict[str, float],
    *,
    now_ts: float,
    quiet: bool = False,
    backoff_path: Path | None = None,
    write_state: bool = True,
) -> dict[str, Any]:
    """Filter alerts with quiet-mode gating and exponential backoff cooldown per alert code."""
    bp = backoff_state_path(backoff_path)
    raw_state = _read_json(bp, {"active": {}})
    active: dict[str, dict[str, Any]] = (
        dict(raw_state.get("active"))
        if isinstance(raw_state, dict) and isinstance(raw_state.get("active"), dict)
        else {}
    )

    emitted: list[dict[str, Any]] = []
    suppressed: list[dict[str, Any]] = []
    current_codes = {str(a["code"]) for a in alerts}
    resolved = sorted(code for code in active if code not in current_codes)
    for code in resolved:
        active.pop(code, None)

    base_cd = float(thresholds["quietCooldownSec"])
    factor = max(1.0, float(thresholds["backoffFactor"]))
    max_cd = max(base_cd, float(thresholds["maxBackoffSec"]))

    for alert in alerts:
        code = str(alert["code"])
        sev = str(alert.get("severity") or "warn")
        rank = SEVERITY_RANK.get(sev, 2)
        prev = active.get(code)
        prev_rank = SEVERITY_RANK.get(str(prev.get("severity") or ""), 0) if isinstance(prev, dict) else 0

        if quiet and sev != "critical":
            suppressed.append({**alert, "suppressedReason": "quiet_mode"})
            continue

        escalated = prev is not None and rank > prev_rank
        next_allowed = float(prev.get("nextAllowedAt") or 0.0) if isinstance(prev, dict) else 0.0
        if prev is not None and now_ts < next_allowed and not escalated:
            suppressed.append({
                **alert,
                "suppressedReason": "backoff_cooldown",
                "retryAfterSec": round(next_allowed - now_ts, 2),
            })
            continue

        if prev is None or escalated:
            next_cd = base_cd
            count = 1
        else:
            prev_cd = float(prev.get("cooldownSec") or base_cd)
            next_cd = min(max_cd, prev_cd * factor)
            count = int(prev.get("count") or 0) + 1

        entry = {
            "severity": sev,
            "count": count,
            "lastEmittedAt": now_ts,
            "cooldownSec": round(next_cd, 2),
            "nextAllowedAt": now_ts + next_cd,
        }
        active[code] = entry
        emitted.append({**alert, "emitCount": count, "nextCooldownSec": round(next_cd, 2)})

    if write_state:
        _atomic_write_json(bp, {"updatedAt": now_ts, "active": active})

    return {
        "emitted": emitted,
        "suppressed": suppressed,
        "resolved": resolved,
        "quiet": quiet,
        "backoffStatePath": str(bp),
    }


def reset_backoff(backoff_path: Path | None = None) -> dict[str, Any]:
    bp = backoff_state_path(backoff_path)
    existed = bp.exists()
    bp.unlink(missing_ok=True)
    return {"ok": True, "cleared": existed, "backoffStatePath": str(bp)}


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
    thresholds: dict[str, Any] | None = None,
    quiet: bool = False,
    write_state: bool = True,
    state_path: Path | None = None,
    backoff_path: Path | None = None,
    claude_root: Path | None = None,
    now_ts: float | None = None,
) -> dict[str, Any]:
    """Run one deterministic zero-token health, drift, and budget tick."""
    t0 = time.perf_counter()
    target_cwd = (cwd or Path.cwd()).resolve()
    ts = time.time() if now_ts is None else float(now_ts)
    resolved_limits = resolve_thresholds(thresholds)

    repo = inspect_repo_health(target_cwd)
    budget = inspect_budget_health(target_cwd, claude_root=claude_root)
    memory = inspect_memory_health(target_cwd, refresh=refresh_memory, stale_days=stale_days, now_ts=ts)
    symbols = inspect_symbol_graph(target_cwd, refresh=refresh_symbols)
    bandit = inspect_bandit_health()

    cache_info: dict[str, Any] = {"skipped": True}
    if check_cache:
        import sb_cache_guard as cache_guard

        cache_info = cache_guard.audit_prefix_stability()

    tick_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    raw_alerts = evaluate_alerts(
        {
            "repo": repo,
            "budget": budget,
            "memory": memory,
            "cache": cache_info,
            "tickMs": tick_ms,
        },
        resolved_limits,
    )
    alert_summary = apply_alert_backoff(
        raw_alerts,
        resolved_limits,
        now_ts=ts,
        quiet=quiet,
        backoff_path=backoff_path,
        write_state=write_state,
    )

    prev = _read_json(nervous_state_path(state_path), {})
    prev_ticks = int(prev.get("tickCount") or 0) if isinstance(prev, dict) else 0

    state: dict[str, Any] = {
        "version": "v1",
        "tickCount": prev_ticks + 1,
        "generatedAt": datetime.fromtimestamp(ts, tz=UTC).isoformat(),
        "timestamp": ts,
        "tickMs": tick_ms,
        "repo": repo,
        "budget": budget,
        "memory": memory,
        "symbols": symbols,
        "bandit": bandit,
        "cache": cache_info,
        "thresholds": resolved_limits,
        "alerts": alert_summary["emitted"],
        "suppressedAlerts": alert_summary["suppressed"],
        "resolvedAlerts": alert_summary["resolved"],
        "quiet": quiet,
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
    thresholds: dict[str, Any] | None = None,
    quiet: bool = False,
    state_path: Path | None = None,
    backoff_path: Path | None = None,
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
            thresholds=thresholds,
            quiet=quiet,
            write_state=True,
            state_path=state_path,
            backoff_path=backoff_path,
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


def _parse_thresholds_json(raw: str) -> dict[str, Any] | None:
    if not raw or not raw.strip():
        return None
    obj = json.loads(raw)
    return obj if isinstance(obj, dict) else None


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
    p_tick.add_argument("--quiet", action="store_true", help="Suppress non-critical alerts")
    p_tick.add_argument("--thresholds", default="", help="Optional JSON object overriding alert thresholds")
    p_tick.add_argument("--json", action="store_true", dest="as_json")

    p_st = sub.add_parser("status", help="Show last recorded nervous system snapshot")
    p_st.add_argument("--json", action="store_true", dest="as_json")

    p_al = sub.add_parser("alerts", help="Show alerts from last recorded tick")
    p_al.add_argument("--json", action="store_true", dest="as_json")

    p_rb = sub.add_parser("reset-backoff", help="Clear persisted alert cooldown backoff state")
    p_rb.add_argument("--json", action="store_true", dest="as_json")

    p_d = sub.add_parser("daemon", help="Run periodic tick loop")
    p_d.add_argument("--cwd", default=".")
    p_d.add_argument("--interval", type=float, default=60.0)
    p_d.add_argument("--max-ticks", type=int, default=0)
    p_d.add_argument("--memory-every", type=int, default=5)
    p_d.add_argument("--symbols-every", type=int, default=1)
    p_d.add_argument("--quiet", action="store_true")
    p_d.add_argument("--thresholds", default="")
    p_d.add_argument("--json", action="store_true", dest="as_json")

    return ap


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    if args.cmd == "tick":
        limits = _parse_thresholds_json(args.thresholds)
        st = run_tick(
            cwd=Path(args.cwd),
            refresh_memory=not args.no_memory,
            refresh_symbols=not args.no_symbols,
            check_cache=args.check_cache,
            stale_days=args.stale_days,
            thresholds=limits,
            quiet=args.quiet,
        )
        if args.as_json:
            print(json.dumps(st, indent=2))
        else:
            print(
                f"Nervous tick #{st['tickCount']} ({st['tickMs']}ms): "
                f"dirty={st['repo']['dirtyFiles']}, budget={st['budget']['alwaysLoadedChars']} chars, "
                f"mem={st['memory']['totalDocs']} docs ({st['memory']['staleCount']} stale), "
                f"syms={st['symbols']['symbols']}, alerts={len(st['alerts'])}"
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
                f"budget={st.get('budget', {}).get('alwaysLoadedChars', 0)} chars, "
                f"alerts={len(st.get('alerts') or [])})"
            )
        return 0

    if args.cmd == "alerts":
        res = read_status()
        if not res["ok"]:
            if args.as_json:
                print(json.dumps({"ok": False, "alerts": [], "suppressedAlerts": []}))
            else:
                print(res["message"])
            return 1
        st = res["state"]
        payload = {
            "ok": True,
            "alerts": st.get("alerts") or [],
            "suppressedAlerts": st.get("suppressedAlerts") or [],
            "resolvedAlerts": st.get("resolvedAlerts") or [],
        }
        if args.as_json:
            print(json.dumps(payload, indent=2))
        elif not payload["alerts"]:
            print("No active alerts.")
        else:
            for a in payload["alerts"]:
                print(f"[{a['severity'].upper()}] {a['code']}: {a['message']}")
        return 0

    if args.cmd == "reset-backoff":
        res = reset_backoff()
        if args.as_json:
            print(json.dumps(res, indent=2))
        else:
            print(f"Backoff state cleared={res['cleared']} ({res['backoffStatePath']})")
        return 0

    if args.cmd == "daemon":
        limits = _parse_thresholds_json(args.thresholds)
        hist = run_daemon(
            cwd=Path(args.cwd),
            interval=args.interval,
            max_ticks=args.max_ticks,
            memory_every=args.memory_every,
            symbols_every=args.symbols_every,
            thresholds=limits,
            quiet=args.quiet,
        )
        if args.as_json:
            print(json.dumps({"ticks": len(hist), "last": hist[-1] if hist else None}, indent=2))
        return 0

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
