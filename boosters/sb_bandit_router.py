#!/usr/bin/env python3
"""ShadiBrain Booster: Empirical Multi-Armed Bandit Route & Effort Optimizer (0 tokens).

Combines static model routing chains with empirical outcome tracking:
  - Classifies task descriptions into routes (or accepts an explicit --route).
  - Supports both UCB1 (deterministic upper confidence bound) and Beta-Bernoulli
    Thompson Sampling (with optional --seed for deterministic reproduction).
  - Applies exponential recency decay (default 21-day half-life) and relative
    model/effort cost weights plus optional provider headroom signals.
  - Stores runtime state under the portable user runtime directory (never in a repo)
    and resets with a stderr warning if a state file is corrupt.
"""

from __future__ import annotations

import argparse
import contextlib
import json
import math
import os
import random
import sys
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from _paths import runtime_dir, shadibrain_home

STATE_VERSION = 1
MAX_EVENTS_PER_ROUTE = 2000
DEFAULT_HALF_LIFE_DAYS = 21.0
DEFAULT_PRIOR_ALPHA = 4.0
DEFAULT_PRIOR_BETA = 1.0
DEFAULT_RANK_ALPHA_STEP = 0.8
DEFAULT_RANK_BETA_STEP = 0.5
DEFAULT_UCB_C = 0.25
DEFAULT_COST_PENALTY = 0.06
LOCK_TIMEOUT_S = 5.0
LOCK_RETRY_S = 0.02
LOCK_STALE_AGE_S = 15.0
LOCK_FORCE_STALE_MULTIPLIER = 10.0

ROUTE_KEYWORDS: dict[str, list[str]] = {
    "audit": ["audit", "security", "review", "diff", "vulnerability", "risky", "cve", "bug hunt"],
    "plan": ["plan", "architect", "architecture", "trade-off", "tradeoff", "design doc", "spec", "roadmap"],
    "tests": ["test", "unittest", "pytest", "vitest", "jest", "edge case", "integration", "coverage", "regression"],
    "build": ["compile", "build", "implement", "feature", "refactor", "fix", "error", "broken", "dependency"],
    "search": ["search", "find", "locate", "index", "explore", "grep", "where is", "list all", "survey", "inventory"],
    "small-edit": ["typo", "rename", "one-line", "small edit", "comment", "tweak", "bump version", "format"],
}

DEFAULT_MODEL_COST_WEIGHT: dict[str, float] = {
    "haiku": 1.0,
    "small": 1.0,
    "fast": 1.0,
    "sonnet": 2.0,
    "medium": 2.0,
    "standard": 2.0,
    "opus": 4.0,
    "large": 4.0,
    "reasoning": 4.0,
}

EFFORT_MULT: dict[str, float] = {
    "low": 0.75,
    "medium": 1.0,
    "high": 1.2,
    "xhigh": 1.45,
    "max": 1.5,
}

FALLBACK_MATRIX: dict[str, Any] = {
    "version": 1,
    "routes": {
        "build": {
            "when": "Feature implementation, CLI compile, error recovery",
            "chain": [
                {"provider": "default", "model": "sonnet", "effort": "high", "subagent": "build"},
                {"provider": "default", "model": "opus", "effort": "medium", "subagent": "build"},
            ],
        },
        "search": {
            "when": "Wide read-only codebase search",
            "chain": [
                {"provider": "default", "model": "haiku", "effort": "low", "subagent": "Explore"},
                {"provider": "default", "model": "sonnet", "effort": "low", "subagent": "Explore"},
            ],
        },
    },
}


def default_state_path() -> Path:
    return runtime_dir() / "bandit-state.json"


def default_matrix_path() -> Path:
    env = os.environ.get("SHADIBRAIN_ROUTE_MATRIX", "").strip()
    if env:
        return Path(env).expanduser()
    user_override = shadibrain_home() / "route-matrix.json"
    if user_override.is_file():
        return user_override
    return REPO_ROOT / "src" / "router" / "route-matrix.json"


def _empty_state() -> dict[str, Any]:
    return {"version": STATE_VERSION, "routes": {}, "updatedAt": 0.0}


def _safe_float(value: Any, fallback: float, lo: float | None = None, hi: float | None = None) -> float:
    try:
        num = float(value)
    except (TypeError, ValueError):
        return fallback
    if not math.isfinite(num):
        return fallback
    if lo is not None and num < lo:
        return lo
    if hi is not None and num > hi:
        return hi
    return num


def _arm_effort(entry: dict[str, Any]) -> str:
    return str(entry.get("effort") or entry.get("level") or "medium").strip() or "medium"


def arm_key(entry: dict[str, Any]) -> str:
    provider = str(entry.get("provider") or "default").strip() or "default"
    model = str(entry.get("model") or "standard").strip() or "standard"
    effort = _arm_effort(entry)
    return f"{provider}:{model}:{effort}"


def classify_route(task: str, available_routes: list[str] | None = None) -> tuple[str, dict[str, int]]:
    low = (task or "").lower()
    scores: dict[str, int] = {}
    for route, kws in ROUTE_KEYWORDS.items():
        if available_routes is not None and route not in available_routes:
            continue
        sc = 0
        for kw in kws:
            if kw in low:
                sc += 2 if " " in kw else 1
        if sc:
            scores[route] = sc
    if not scores:
        if available_routes and "build" not in available_routes:
            return available_routes[0], {}
        return "build", {}
    best = min(scores.items(), key=lambda kv: (-kv[1], kv[0]))[0]
    return best, scores


def _parse_passed(value: Any) -> int | None:
    if isinstance(value, bool):
        return 1 if value else 0
    if isinstance(value, int) and value in (0, 1):
        return value
    return None


def _read_lock_pid(lock_path: Path) -> int | None:
    try:
        lines = lock_path.read_text(encoding="ascii", errors="ignore").strip().splitlines()
    except OSError:
        return None
    if not lines:
        return None
    try:
        pid = int(lines[0].strip())
    except ValueError:
        return None
    return pid if pid > 0 else None


def _pid_is_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if pid == os.getpid():
        return True
    if os.name == "posix":
        try:
            os.kill(pid, 0)
            return True
        except ProcessLookupError:
            return False
        except PermissionError:
            return True
        except OSError:
            return False
    return False


@contextlib.contextmanager
def _state_lock(
    state_path: Path,
    timeout_s: float = LOCK_TIMEOUT_S,
    stale_age_s: float = LOCK_STALE_AGE_S,
):
    lock_path = state_path.with_name(f"{state_path.name}.lock")
    state_path.parent.mkdir(parents=True, exist_ok=True)
    deadline = time.monotonic() + max(0.0, timeout_s)
    force_stale_age_s = max(0.0, stale_age_s) * LOCK_FORCE_STALE_MULTIPLIER
    acquired = False
    last_err: OSError | None = None
    while True:
        try:
            fd = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            try:
                os.write(fd, f"{os.getpid()}\n".encode("ascii"))
            finally:
                os.close(fd)
            acquired = True
            break
        except FileExistsError:
            unlinked = False
            try:
                age = time.time() - lock_path.stat().st_mtime
                if age >= stale_age_s:
                    # Remove a stale lock when age exceeds stale_age_s and the recorded PID
                    # is unreadable or not alive, or when age is far beyond stale_age_s
                    # (reused PID after a crash). On Windows, PID liveness is checked only
                    # for the current process (os.kill is never called on Windows). Across
                    # platforms a narrow check-then-unlink window remains for concurrent
                    # writers recovering post-crash; full mutual exclusion under post-crash
                    # contention requires OS advisory locks (fcntl.flock / msvcrt.locking).
                    holder_pid = _read_lock_pid(lock_path)
                    if age >= force_stale_age_s or holder_pid is None or not _pid_is_alive(holder_pid):
                        lock_path.unlink(missing_ok=True)
                        unlinked = True
            except OSError as exc:
                last_err = exc
            if unlinked and time.monotonic() < deadline:
                continue
        except PermissionError as exc:
            last_err = exc
        if time.monotonic() >= deadline:
            break
        time.sleep(LOCK_RETRY_S)
    if not acquired:
        detail = f" ({last_err})" if last_err else ""
        raise TimeoutError(f"timed out acquiring bandit state lock: {lock_path}{detail}")
    try:
        yield lock_path
    finally:
        try:
            holder_pid = _read_lock_pid(lock_path)
            if holder_pid in (None, os.getpid()):
                lock_path.unlink(missing_ok=True)
        except OSError as exc:
            sys.stderr.write(f"shadibrain bandit: failed to remove lock {lock_path}: {exc}\n")


def _backup_corrupt_state(p: Path) -> tuple[Path | None, str]:
    if not p.exists():
        return None, "state file does not exist"
    ts = datetime.now(UTC).strftime("%Y%m%dT%H%M%S%fZ")
    backup = p.with_name(f"{p.name}.corrupt-{ts}")
    try:
        os.replace(p, backup)
        return backup, ""
    except OSError as exc:
        return None, str(exc)


def _save_state_unlocked(state: dict[str, Any], p: Path) -> Path:
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(f"{p.name}.{os.getpid()}.{time.time_ns()}.tmp")
    tmp.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")
    try:
        os.replace(tmp, p)
    except OSError:
        tmp.unlink(missing_ok=True)
        raise
    return p


def _handle_corrupt_state(p: Path, detail: str, *, for_write: bool = False) -> dict[str, Any]:
    backup, backup_err = _backup_corrupt_state(p)
    if backup is not None:
        sys.stderr.write(f"shadibrain bandit: {detail} at {p} (backed up to {backup}); resetting state.\n")
        fresh = _empty_state()
        _save_state_unlocked(fresh, p)
        return fresh
    reason = f" ({backup_err})" if backup_err else ""
    if for_write:
        sys.stderr.write(
            f"shadibrain bandit: {detail} at {p}; backup failed{reason}, leaving file untouched and refusing write.\n"
        )
        raise OSError(f"refusing to overwrite corrupt bandit state at {p}: backup failed{reason}")
    sys.stderr.write(
        f"shadibrain bandit: {detail} at {p}; backup failed{reason}, leaving file untouched and continuing with in-memory fresh state.\n"
    )
    return _empty_state()


def _load_state_unlocked(p: Path, *, for_write: bool = False) -> dict[str, Any]:
    if not p.exists():
        return _empty_state()
    try:
        raw = json.loads(p.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as exc:
        return _handle_corrupt_state(p, f"corrupt state ({exc})", for_write=for_write)
    if not isinstance(raw, dict) or not isinstance(raw.get("routes"), dict):
        return _handle_corrupt_state(p, "invalid state schema", for_write=for_write)
    cleaned_routes: dict[str, list[dict[str, Any]]] = {}
    for rname, events in raw["routes"].items():
        if not isinstance(rname, str) or not isinstance(events, list):
            continue
        valid: list[dict[str, Any]] = []
        for ev in events:
            if not isinstance(ev, dict) or not isinstance(ev.get("armKey"), str):
                continue
            parsed_pass = _parse_passed(ev.get("passed"))
            if parsed_pass is None:
                continue
            valid.append({**ev, "passed": parsed_pass})
        cleaned_routes[rname] = valid[-MAX_EVENTS_PER_ROUTE:]
    return {
        "version": STATE_VERSION,
        "routes": cleaned_routes,
        "updatedAt": _safe_float(raw.get("updatedAt"), 0.0, lo=0.0),
    }


def load_state(state_path: Path | None = None) -> dict[str, Any]:
    p = state_path or default_state_path()
    if not p.exists():
        return _empty_state()
    with _state_lock(p):
        return _load_state_unlocked(p)


def save_state(state: dict[str, Any], state_path: Path | None = None) -> Path:
    p = state_path or default_state_path()
    with _state_lock(p):
        return _save_state_unlocked(state, p)


def reset_state(state_path: Path | None = None) -> dict[str, Any]:
    p = save_state(_empty_state(), state_path)
    return {"reset": True, "statePath": str(p)}


def load_health(health_path: Path | None = None) -> dict[str, Any]:
    if health_path is None:
        env = os.environ.get("SHADIBRAIN_HEALTH_FILE", "").strip()
        if not env:
            return {"accounts": {}}
        health_path = Path(env).expanduser()
    if not health_path.is_file():
        return {"accounts": {}}
    try:
        data = json.loads(health_path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as exc:
        sys.stderr.write(f"shadibrain bandit: invalid health file {health_path} ({exc}); ignoring.\n")
        return {"accounts": {}}
    return data if isinstance(data, dict) else {"accounts": {}}


def _provider_headroom(provider: str, health: dict[str, Any], pools: dict[str, list[str]]) -> tuple[float, str]:
    accounts = health.get("accounts")
    if not isinstance(accounts, dict) or not accounts:
        return 1.0, provider
    candidates = pools.get(provider) if isinstance(pools.get(provider), list) else [provider]
    best_factor = -1.0
    best_inst = str(candidates[0]) if candidates else provider
    found = False
    for inst in candidates:
        info = accounts.get(str(inst))
        if not isinstance(info, dict):
            continue
        found = True
        status = str(info.get("status") or "OK").upper()
        if status in ("DISABLED", "EXHAUSTED", "COOLDOWN", "BLOCKED"):
            factor = 0.0
        elif info.get("unlimited"):
            factor = 1.0
        else:
            u5 = _safe_float(info.get("fiveHourPct") or info.get("utilization5h"), 0.0, lo=0.0, hi=100.0)
            u7 = _safe_float(info.get("sevenDayPct") or info.get("utilization7d"), 0.0, lo=0.0, hi=100.0)
            util = max(u5, u7)
            factor = 0.0 if util >= 98.0 else max(0.08, 1.0 - (util / 115.0))
        if factor > best_factor:
            best_factor = factor
            best_inst = str(inst)
    if not found:
        return 1.0, provider
    return round(max(0.0, best_factor), 3), best_inst


def record_outcome(
    route: str,
    provider: str,
    model: str,
    effort: str,
    passed: bool | int,
    tokens: int = 0,
    duration_s: float = 0.0,
    ts: float | None = None,
    state_path: Path | None = None,
) -> dict[str, Any]:
    clean_route = str(route or "").strip()
    if not clean_route:
        raise ValueError("route must be a non-empty string")
    parsed_passed = _parse_passed(passed)
    if parsed_passed is None:
        raise ValueError(f"passed must be a bool or 0/1, got {passed!r}")
    entry = {"provider": provider, "model": model, "effort": effort}
    ak = arm_key(entry)
    now = _safe_float(ts, time.time(), lo=0.0) if ts is not None else time.time()
    p = state_path or default_state_path()
    with _state_lock(p):
        state = _load_state_unlocked(p, for_write=True)
        events = state["routes"].setdefault(clean_route, [])
        events.append(
            {
                "ts": now,
                "armKey": ak,
                "provider": str(provider or "default"),
                "model": str(model or "standard"),
                "effort": str(effort or "medium"),
                "passed": parsed_passed,
                "tokens": max(0, int(tokens)),
                "durationS": _safe_float(duration_s, 0.0, lo=0.0),
            }
        )
        if len(events) > MAX_EVENTS_PER_ROUTE:
            state["routes"][clean_route] = events[-MAX_EVENTS_PER_ROUTE:]
        state["updatedAt"] = now
        saved = _save_state_unlocked(state, p)
    return {
        "recorded": True,
        "route": clean_route,
        "armKey": ak,
        "passed": bool(parsed_passed),
        "tokens": max(0, int(tokens)),
        "statePath": str(saved),
    }


def _arm_stats(
    events: list[dict[str, Any]],
    half_life_days: float = DEFAULT_HALF_LIFE_DAYS,
    now: float | None = None,
) -> tuple[dict[str, dict[str, float]], float]:
    ref_now = time.time() if now is None else float(now)
    hl = max(0.01, _safe_float(half_life_days, DEFAULT_HALF_LIFE_DAYS, lo=0.01))
    decay_lambda = math.log(2.0) / (hl * 86400.0)
    stats: dict[str, dict[str, float]] = {}
    total_w = 0.0
    for ev in events:
        ak = str(ev.get("armKey") or "")
        if not ak:
            continue
        ev_ts = _safe_float(ev.get("ts"), ref_now, lo=0.0)
        age = max(0.0, ref_now - ev_ts)
        w = math.exp(-decay_lambda * age)
        parsed_pass = _parse_passed(ev.get("passed"))
        if parsed_pass is None:
            continue
        passed = 1.0 if parsed_pass == 1 else 0.0
        tokens = _safe_float(ev.get("tokens"), 0.0, lo=0.0)
        s = stats.setdefault(ak, {"w_trials": 0.0, "w_pass": 0.0, "w_tokens": 0.0, "raw_n": 0.0})
        s["w_trials"] += w
        s["w_pass"] += w * passed
        s["w_tokens"] += w * tokens
        s["raw_n"] += 1.0
        total_w += w
    return stats, total_w


def _score_arm(
    idx: int,
    entry: dict[str, Any],
    stats: dict[str, dict[str, float]],
    total_w: float,
    strategy: str,
    explore: bool,
    rng: random.Random,
    priors_cfg: dict[str, Any],
    health: dict[str, Any],
    pools: dict[str, list[str]],
) -> dict[str, Any]:
    ak = arm_key(entry)
    model = str(entry.get("model") or "standard")
    effort = _arm_effort(entry)
    provider = str(entry.get("provider") or "default")

    base_alpha = _safe_float(priors_cfg.get("defaultPriorAlpha"), DEFAULT_PRIOR_ALPHA, lo=0.1)
    base_beta = _safe_float(priors_cfg.get("defaultPriorBeta"), DEFAULT_PRIOR_BETA, lo=0.1)
    alpha_step = _safe_float(priors_cfg.get("rankAlphaStep"), DEFAULT_RANK_ALPHA_STEP, lo=0.0)
    beta_step = _safe_float(priors_cfg.get("rankBetaStep"), DEFAULT_RANK_BETA_STEP, lo=0.0)
    ucb_c = _safe_float(priors_cfg.get("ucbExploration"), DEFAULT_UCB_C, lo=0.0)
    cost_penalty = _safe_float(priors_cfg.get("costPenalty"), DEFAULT_COST_PENALTY, lo=0.0)
    raw_cost_weights = priors_cfg.get("costWeights")
    extra_cost_weights = raw_cost_weights if isinstance(raw_cost_weights, dict) else {}
    cost_map = {**DEFAULT_MODEL_COST_WEIGHT, **extra_cost_weights}

    prior_alpha = _safe_float(entry.get("priorAlpha"), max(1.0, base_alpha - idx * alpha_step), lo=0.1)
    prior_beta = _safe_float(entry.get("priorBeta"), base_beta + idx * beta_step, lo=0.1)

    st = stats.get(ak) or {"w_trials": 0.0, "w_pass": 0.0, "w_tokens": 0.0, "raw_n": 0.0}
    alpha = prior_alpha + st["w_pass"]
    beta = prior_beta + max(0.0, st["w_trials"] - st["w_pass"])
    posterior_pass = alpha / (alpha + beta)

    ucb_bonus = 0.0
    sampled_pass = posterior_pass
    if strategy == "thompson":
        sampled_pass = rng.betavariate(alpha, beta) if explore else posterior_pass
        quality = sampled_pass
    else:
        if explore and total_w > 0.0:
            ucb_bonus = ucb_c * math.sqrt(math.log(total_w + 2.0) / (st["w_trials"] + 1.0))
        quality = posterior_pass + ucb_bonus

    model_cost = _safe_float(entry.get("costWeight"), _safe_float(cost_map.get(model), 2.5, lo=0.1), lo=0.1)
    base_cost = model_cost * EFFORT_MULT.get(effort, 1.0)
    cost_factor = 1.0 / (1.0 + cost_penalty * base_cost)
    headroom, best_inst = _provider_headroom(provider, health, pools)
    score = 0.0 if headroom <= 0.0 else quality * cost_factor * headroom

    return {
        "staticRank": idx + 1,
        "armKey": ak,
        "entry": entry,
        "providerInstanceId": best_inst,
        "posteriorPass": round(posterior_pass, 4),
        "sampledPass": round(sampled_pass, 4),
        "ucbBonus": round(ucb_bonus, 4),
        "trials": int(st["raw_n"]),
        "costWeight": round(base_cost, 3),
        "headroom": headroom,
        "score": round(score, 4),
    }


def load_route_matrix(matrix_path: Path | None = None) -> dict[str, Any]:
    p = matrix_path if matrix_path is not None else default_matrix_path()
    try:
        data = json.loads(p.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as exc:
        sys.stderr.write(f"shadibrain bandit: invalid route matrix {p} ({exc}); using fallback.\n")
        return FALLBACK_MATRIX
    if not isinstance(data, dict) or not isinstance(data.get("routes"), dict) or not data["routes"]:
        sys.stderr.write(f"shadibrain bandit: malformed route matrix {p}; using fallback.\n")
        return FALLBACK_MATRIX
    return data


def pick_route(
    task: str = "",
    route: str | None = None,
    strategy: str = "ucb1",
    explore: bool = True,
    seed: int | None = None,
    matrix_path: Path | None = None,
    health_path: Path | None = None,
    state_path: Path | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    chosen_strategy = strategy if strategy in ("ucb1", "thompson") else "ucb1"
    resolved_matrix = matrix_path if matrix_path is not None else default_matrix_path()
    resolved_state = state_path if state_path is not None else default_state_path()
    matrix = load_route_matrix(resolved_matrix)
    health = load_health(health_path)
    pools = matrix.get("pools") if isinstance(matrix.get("pools"), dict) else {}
    routes = matrix.get("routes") if isinstance(matrix.get("routes"), dict) else {}
    route_names = list(routes.keys())

    if route and route in routes:
        chosen_route = route
        route_scores = {route: 10}
    else:
        chosen_route, route_scores = classify_route(task, available_routes=route_names or None)
        if chosen_route not in routes and route_names:
            chosen_route = route_names[0]

    route_cfg = routes.get(chosen_route) if isinstance(routes.get(chosen_route), dict) else {}
    chain = route_cfg.get("chain") if isinstance(route_cfg.get("chain"), list) else []
    priors_cfg = dict(matrix.get("banditPriors") or {}) if isinstance(matrix.get("banditPriors"), dict) else {}
    if isinstance(route_cfg.get("banditPriors"), dict):
        priors_cfg.update(route_cfg["banditPriors"])

    half_life = _safe_float(priors_cfg.get("halfLifeDays"), DEFAULT_HALF_LIFE_DAYS, lo=0.01)
    state = load_state(resolved_state)
    events = state["routes"].get(chosen_route, [])
    stats, total_w = _arm_stats(events, half_life_days=half_life, now=now)
    rng = random.Random(seed) if seed is not None else random.Random()

    ranked = [
        _score_arm(idx, entry, stats, total_w, chosen_strategy, explore, rng, priors_cfg, health, pools)
        for idx, entry in enumerate(chain)
        if isinstance(entry, dict)
    ]
    ranked.sort(key=lambda r: (-r["score"], r["staticRank"]))
    winner = ranked[0] if ranked else None
    static_first = next((r for r in ranked if r["staticRank"] == 1), None)
    reordered = bool(winner and static_first and winner["armKey"] != static_first["armKey"])

    return {
        "route": chosen_route,
        "strategy": chosen_strategy,
        "coldStart": total_w == 0.0,
        "matrixPath": str(resolved_matrix),
        "statePath": str(resolved_state),
        "routeSignals": route_scores,
        "selected": winner,
        "reorderedFromStatic": reordered,
        "rankedChain": ranked,
        "generatedAt": datetime.now(UTC).isoformat(),
    }


def leaderboard(
    route: str | None = None,
    matrix_path: Path | None = None,
    health_path: Path | None = None,
    state_path: Path | None = None,
) -> dict[str, Any]:
    matrix = load_route_matrix(matrix_path)
    available = matrix.get("routes") if isinstance(matrix.get("routes"), dict) else {}
    if route:
        if route not in available:
            known = ", ".join(sorted(available.keys()))
            raise ValueError(f"unknown route {route!r}; available routes: {known}")
        routes = [route]
    else:
        routes = list(available.keys())
    out: dict[str, Any] = {}
    for r in routes:
        res = pick_route(
            route=r,
            strategy="ucb1",
            explore=False,
            matrix_path=matrix_path,
            health_path=health_path,
            state_path=state_path,
        )
        out[r] = {
            "topArm": res["selected"]["armKey"] if res["selected"] else None,
            "coldStart": res["coldStart"],
            "reordered": res["reorderedFromStatic"],
            "arms": res["rankedChain"][:4],
        }
    return out


def _build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(description="ShadiBrain Empirical Bandit Model-Route Optimizer")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_pick = sub.add_parser("pick", help="Select optimal route, model & effort via UCB1 or Thompson Sampling")
    p_pick.add_argument("--task", default="", help="Task description for auto-classification")
    p_pick.add_argument("--route", default="", help="Explicit route override")
    p_pick.add_argument("--strategy", default="ucb1", choices=["ucb1", "thompson"])
    p_pick.add_argument("--seed", type=int, default=None, help="Optional RNG seed for Thompson Sampling")
    p_pick.add_argument("--no-explore", action="store_true")
    p_pick.add_argument("--matrix", default="", help="Path to route-matrix.json")
    p_pick.add_argument("--state", default="", help="Path to bandit-state.json")
    p_pick.add_argument("--json", action="store_true")

    p_rec = sub.add_parser("record", help="Record an empirical pass/fail outcome for a route arm")
    p_rec.add_argument("--route", required=True)
    p_rec.add_argument("--provider", default="claude-code")
    p_rec.add_argument("--model", required=True)
    p_rec.add_argument("--effort", "--level", dest="effort", default="high")
    p_rec.add_argument("--verdict", required=True, choices=["pass", "fail"])
    p_rec.add_argument("--tokens", type=int, default=0)
    p_rec.add_argument("--duration", type=float, default=0.0)
    p_rec.add_argument("--state", default="", help="Path to bandit-state.json")
    p_rec.add_argument("--json", action="store_true")

    p_lb = sub.add_parser("leaderboard", help="Show empirical quality-per-cost route leaderboard")
    p_lb.add_argument("--route", default="")
    p_lb.add_argument("--matrix", default="", help="Path to route-matrix.json")
    p_lb.add_argument("--state", default="", help="Path to bandit-state.json")
    p_lb.add_argument("--json", action="store_true")

    p_rst = sub.add_parser("reset", help="Clear persisted bandit state")
    p_rst.add_argument("--state", default="", help="Path to bandit-state.json")
    p_rst.add_argument("--json", action="store_true")
    return ap


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    state_p = Path(args.state).expanduser() if getattr(args, "state", "") else None
    matrix_p = Path(args.matrix).expanduser() if getattr(args, "matrix", "") else None

    if args.cmd == "pick":
        res = pick_route(
            task=args.task,
            route=args.route or None,
            strategy=args.strategy,
            explore=not args.no_explore,
            seed=args.seed,
            matrix_path=matrix_p,
            state_path=state_p,
        )
        if args.json:
            print(json.dumps(res, indent=2))
            return 0
        sel = res["selected"]
        if not sel:
            print(f"No chain for route={res['route']}")
            return 1
        e = sel["entry"]
        tag = " [BANDIT OVERRIDE]" if res["reorderedFromStatic"] else ""
        print(f"Route: {res['route']} ({res['strategy']}){tag}")
        print(
            f"Winner: {e.get('provider', 'default')}/{e.get('model', 'standard')} "
            f"(effort={_arm_effort(e)}, score={sel['score']}, pass={sel['posteriorPass']}, trials={sel['trials']})"
        )
        for r in res["rankedChain"][1:4]:
            re_ = r["entry"]
            print(f"  Fallback: {re_.get('provider')}/{re_.get('model')} ({_arm_effort(re_)}) score={r['score']}")
        return 0

    if args.cmd == "record":
        res = record_outcome(
            route=args.route,
            provider=args.provider,
            model=args.model,
            effort=args.effort,
            passed=(args.verdict == "pass"),
            tokens=args.tokens,
            duration_s=args.duration,
            state_path=state_p,
        )
        print(json.dumps(res, indent=2) if args.json else f"Recorded {args.verdict} for {res['armKey']} on route={args.route}")
        return 0

    if args.cmd == "leaderboard":
        try:
            res = leaderboard(route=args.route or None, matrix_path=matrix_p, state_path=state_p)
        except ValueError as exc:
            sys.stderr.write(f"shadibrain bandit: {exc}\n")
            return 2
        if args.json:
            print(json.dumps(res, indent=2))
            return 0
        for rname, info in res.items():
            flag = " *REORDER*" if info["reordered"] else ""
            print(f"[{rname}] top={info['topArm']}{flag}")
            for a in info["arms"][:3]:
                print(f"  #{a['staticRank']} {a['armKey']} score={a['score']} pass={a['posteriorPass']} n={a['trials']}")
        return 0

    if args.cmd == "reset":
        res = reset_state(state_path=state_p)
        print(json.dumps(res, indent=2) if args.json else f"Reset bandit state at {res['statePath']}")
        return 0

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
