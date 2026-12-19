#!/usr/bin/env python3
"""ShadiBrain Booster: Local Privacy-First Token & Latency Telemetry Store (0 tokens).

Records booster, hook, and session token/latency metrics into an append-only
local JSONL store (`runtime/telemetry-events.jsonl`) and builds atomic health
snapshots (`runtime/booster-telemetry.json`) with zero cloud calls.

Privacy guarantees:
  - Strips hardcoded credentials (shared DLP rules + private-key spans + high-entropy secrets).
  - Redacts email addresses, IPv4 addresses, and local home-directory paths before persistence.
  - Never transmits telemetry off-machine.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import sb_cache_guard as cache_guard
import sb_git_precommit as precommit
from _paths import runtime_dir

DEFAULT_EVENTS_NAME = "telemetry-events.jsonl"
DEFAULT_SNAPSHOT_NAME = "booster-telemetry.json"
BUDGET_STANDARD_TOKENS = 700

PRIVATE_KEY_BLOCK_RE = re.compile(
    r"-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----(?:(?!-----BEGIN )[\s\S])*?-----END \1PRIVATE KEY-----"
)
PRIVATE_KEY_LINE_RE = re.compile(
    r"-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----.*?(?:-----END \1PRIVATE KEY-----|$)"
)
EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
IPV4_RE = re.compile(r"\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b")
WIN_HOME_RE = re.compile(r"[A-Za-z]:\\Users\\[^\\/\s\"']+", re.IGNORECASE)
WIN_HOME_SLASH_RE = re.compile(r"[A-Za-z]:/Users/[^\\/\s\"']+", re.IGNORECASE)
POSIX_HOME_RE = re.compile(r"(?:/Users/|/home/)[^/\s\"']+")
MAX_STR_LEN = 240
MAX_META_KEYS = 16


def events_path(custom: Path | None = None) -> Path:
    return custom.resolve() if custom else (runtime_dir() / DEFAULT_EVENTS_NAME)


def snapshot_path(custom: Path | None = None) -> Path:
    return custom.resolve() if custom else (runtime_dir() / DEFAULT_SNAPSHOT_NAME)


def atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{time.time_ns()}.tmp")
    tmp.write_text(text, encoding="utf-8", newline="\n")
    try:
        os.replace(tmp, path)
    except OSError:
        tmp.unlink(missing_ok=True)
        raise


def atomic_write_json(path: Path, obj: Any) -> None:
    atomic_write_text(path, json.dumps(obj, indent=2) + "\n")


def _mask_secrets_line(line: str) -> str:
    masked = line
    for rule_name, pat in precommit.DLP_RULES:
        if rule_name == "private_key":
            masked = PRIVATE_KEY_LINE_RE.sub("[REDACTED private_key]", masked)
        else:
            masked = pat.sub(f"[REDACTED {rule_name}]", masked)

    def _replace_assign(m: re.Match[str]) -> str:
        val = m.group(1)
        if val.startswith(("${", "$", "process.env", "os.environ")) or precommit._shannon_entropy(val) < 3.5:
            return m.group(0)
        start, end = m.span(1)
        base = m.start(0)
        return m.group(0)[: start - base] + "[REDACTED high_entropy_secret]" + m.group(0)[end - base :]

    return precommit.SECRET_ASSIGN_RE.sub(_replace_assign, masked)


def strip_pii(text: str, max_len: int = MAX_STR_LEN) -> str:
    """Strip secrets, emails, IPv4 addresses, and user home paths from text."""
    raw = PRIVATE_KEY_BLOCK_RE.sub("[REDACTED private_key]", str(text or ""))
    lines = [_mask_secrets_line(ln) for ln in raw.splitlines()]
    cleaned = " ".join(ln.strip() for ln in lines if ln.strip())
    cleaned = EMAIL_RE.sub("[REDACTED email]", cleaned)
    cleaned = IPV4_RE.sub("[REDACTED ip]", cleaned)
    cleaned = WIN_HOME_RE.sub("<HOME>", cleaned)
    cleaned = WIN_HOME_SLASH_RE.sub("<HOME>", cleaned)
    cleaned = POSIX_HOME_RE.sub("<HOME>", cleaned)
    if len(cleaned) > max_len:
        cleaned = cleaned[: max_len - 3].rstrip() + "..."
    return cleaned


def _sanitize_meta(meta: dict[str, Any] | None) -> dict[str, Any]:
    if not isinstance(meta, dict):
        return {}
    out: dict[str, Any] = {}
    for k in sorted(meta.keys())[:MAX_META_KEYS]:
        key = re.sub(r"[^A-Za-z0-9._-]", "_", str(k))[:48]
        if not key:
            continue
        v = meta[k]
        if isinstance(v, (bool, int, float)) or v is None:
            out[key] = v
        elif isinstance(v, str):
            out[key] = strip_pii(v, max_len=160)
        elif isinstance(v, (list, tuple)):
            out[key] = [
                strip_pii(str(item), max_len=80) if isinstance(item, str) else item
                for item in list(v)[:8]
                if isinstance(item, (str, int, float, bool))
            ]
        else:
            out[key] = strip_pii(str(v), max_len=120)
    return out


def _safe_nonneg_float(val: Any) -> float:
    try:
        num = float(val)
    except (TypeError, ValueError):
        return 0.0
    return round(max(0.0, num), 3)


def _safe_nonneg_int(val: Any) -> int:
    try:
        num = int(val)
    except (TypeError, ValueError):
        return 0
    return max(0, num)


def sanitize_record(raw: dict[str, Any]) -> dict[str, Any]:
    """Normalize and PII-strip one telemetry event record."""
    ts = raw.get("ts")
    try:
        ts_val = float(ts) if ts is not None else time.time()
    except (TypeError, ValueError):
        ts_val = time.time()
    iso = str(raw.get("iso") or datetime.fromtimestamp(ts_val, tz=UTC).isoformat())
    rec: dict[str, Any] = {
        "ts": round(ts_val, 3),
        "iso": iso[:32],
        "kind": strip_pii(str(raw.get("kind") or "booster"), max_len=32).lower() or "booster",
        "name": strip_pii(str(raw.get("name") or "unknown"), max_len=64) or "unknown",
        "latencyMs": _safe_nonneg_float(raw.get("latencyMs", 0.0)),
        "tokensIn": _safe_nonneg_int(raw.get("tokensIn", 0)),
        "tokensOut": _safe_nonneg_int(raw.get("tokensOut", 0)),
        "tokensSaved": _safe_nonneg_int(raw.get("tokensSaved", 0)),
        "ok": bool(raw.get("ok", True)),
    }
    if raw.get("rollupCount"):
        rec["rollupCount"] = _safe_nonneg_int(raw["rollupCount"])
    if raw.get("errorCount"):
        rec["errorCount"] = _safe_nonneg_int(raw["errorCount"])
    meta = _sanitize_meta(raw.get("meta") if isinstance(raw.get("meta"), dict) else None)
    if meta:
        rec["meta"] = meta
    return rec


def record_event(
    kind: str,
    name: str,
    *,
    latency_ms: float = 0.0,
    tokens_in: int = 0,
    tokens_out: int = 0,
    tokens_saved: int = 0,
    ok: bool = True,
    meta: dict[str, Any] | None = None,
    ts: float | None = None,
    path: Path | None = None,
) -> dict[str, Any]:
    """Append one privacy-sanitized metric event to the local JSONL store."""
    rec = sanitize_record({
        "ts": ts if ts is not None else time.time(),
        "kind": kind,
        "name": name,
        "latencyMs": latency_ms,
        "tokensIn": tokens_in,
        "tokensOut": tokens_out,
        "tokensSaved": tokens_saved,
        "ok": ok,
        "meta": meta or {},
    })
    ep = events_path(path)
    ep.parent.mkdir(parents=True, exist_ok=True)
    with ep.open("a", encoding="utf-8", newline="\n") as fh:
        fh.write(json.dumps(rec, separators=(",", ":")) + "\n")
    return rec


def load_events(
    path: Path | None = None,
    *,
    since_ts: float | None = None,
    kind: str | None = None,
    name: str | None = None,
) -> list[dict[str, Any]]:
    """Load events from JSONL, skipping malformed lines cleanly."""
    ep = events_path(path)
    if not ep.is_file():
        return []
    out: list[dict[str, Any]] = []
    kind_f = kind.strip().lower() if kind else None
    name_f = name.strip() if name else None
    with ep.open("r", encoding="utf-8", errors="ignore") as fh:
        for line in fh:
            s = line.strip()
            if not s:
                continue
            try:
                obj = json.loads(s)
            except ValueError:
                continue
            if not isinstance(obj, dict):
                continue
            rec = sanitize_record(obj)
            if since_ts is not None and rec["ts"] < since_ts:
                continue
            if kind_f and rec["kind"] != kind_f:
                continue
            if name_f and rec["name"] != name_f:
                continue
            out.append(rec)
    return out


def build_snapshot(
    *,
    events_file: Path | None = None,
    snapshot_file: Path | None = None,
    check_cache: bool = False,
    write: bool = True,
) -> dict[str, Any]:
    """Build and optionally persist an atomic local telemetry snapshot."""
    rows = load_events(events_file)
    total_events = sum(int(r.get("rollupCount", 1)) for r in rows)
    total_errors = sum(
        int(r["errorCount"]) if "errorCount" in r else (0 if r["ok"] else 1)
        for r in rows
    )
    tokens_in = sum(r["tokensIn"] for r in rows)
    tokens_out = sum(r["tokensOut"] for r in rows)
    tokens_saved = sum(r["tokensSaved"] for r in rows)
    cache_res = cache_guard.audit_prefix_stability() if check_cache else {"skipped": True}

    alerts: list[dict[str, str]] = []
    if check_cache and not cache_res.get("allStable"):
        alerts.append({"key": "cache_unstable", "msg": "SessionStart hook output is not byte-stable"})
    if total_events > 0 and (total_errors / total_events) >= 0.25:
        pct = round((total_errors / total_events) * 100.0, 1)
        alerts.append({"key": "high_error_rate", "msg": f"Local booster error rate elevated: {pct}%"})

    payload = {
        "version": 2,
        "updatedAt": datetime.now(UTC).isoformat(),
        "eventsCount": total_events,
        "recordsOnDisk": len(rows),
        "errorCount": total_errors,
        "tokensIn": tokens_in,
        "tokensOut": tokens_out,
        "tokensSaved": tokens_saved,
        "cacheAudit": cache_res,
        "alerts": alerts,
    }
    if write:
        atomic_write_json(snapshot_path(snapshot_file), payload)
    return payload


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="sb_telemetry.py", description="ShadiBrain privacy-first token & latency telemetry")
    sub = ap.add_subparsers(dest="subcmd", required=True)

    p_rec = sub.add_parser("record", help="Append one privacy-sanitized metric event")
    p_rec.add_argument("--kind", default="booster")
    p_rec.add_argument("--name", required=True)
    p_rec.add_argument("--latency-ms", type=float, default=0.0)
    p_rec.add_argument("--tokens-in", type=int, default=0)
    p_rec.add_argument("--tokens-out", type=int, default=0)
    p_rec.add_argument("--tokens-saved", type=int, default=0)
    p_rec.add_argument("--failed", action="store_true")
    p_rec.add_argument("--meta", default="", help="Optional JSON object string")
    p_rec.add_argument("--store", default="", help="Override telemetry JSONL path")
    p_rec.add_argument("--json", action="store_true", dest="as_json")

    p_snap = sub.add_parser("snapshot", help="Write and print local telemetry health snapshot")
    p_snap.add_argument("--store", default="")
    p_snap.add_argument("--out", default="")
    p_snap.add_argument("--check-cache", action="store_true")
    p_snap.add_argument("--no-write", action="store_true")
    p_snap.add_argument("--json", action="store_true", dest="as_json")

    args = ap.parse_args(argv)
    store_p = Path(args.store) if getattr(args, "store", "") else None

    if args.subcmd == "record":
        meta_obj: dict[str, Any] = {}
        if args.meta:
            try:
                parsed = json.loads(args.meta)
                if isinstance(parsed, dict):
                    meta_obj = parsed
            except ValueError:
                meta_obj = {"note": args.meta}
        rec = record_event(
            args.kind,
            args.name,
            latency_ms=args.latency_ms,
            tokens_in=args.tokens_in,
            tokens_out=args.tokens_out,
            tokens_saved=args.tokens_saved,
            ok=not args.failed,
            meta=meta_obj,
            path=store_p,
        )
        print(json.dumps(rec, indent=2) if args.as_json else f"Recorded {rec['kind']}:{rec['name']} ({rec['latencyMs']} ms)")
        return 0

    if args.subcmd == "snapshot":
        snap = build_snapshot(
            events_file=store_p,
            snapshot_file=Path(args.out) if args.out else None,
            check_cache=args.check_cache,
            write=not args.no_write,
        )
        if args.as_json:
            print(json.dumps(snap, indent=2))
        else:
            print(
                f"ShadiBrain Telemetry: {snap['eventsCount']} events, "
                f"{snap['tokensSaved']} tokens saved, {len(snap['alerts'])} alerts"
            )
        return 0

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
