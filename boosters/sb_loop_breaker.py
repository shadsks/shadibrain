#!/usr/bin/env python3
"""shadibrain Booster: Zero-Token Runaway Loop Circuit Breaker.

Tracks repeated identical failures and edit-thrashing loops per session/agent:
  - Normalizes error text (strips line/col numbers, hex addresses, ISO timestamps)
    and hashes (tool, normalized_error).
  - At 3 identical failures: emits WARN directive to stop blind retries.
  - At 4+ identical failures (or 5+ edits to the same file while failing): emits BLOCK.
  - Resets counters cleanly when a test/build command succeeds.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import time
from pathlib import Path
from typing import Any

from _paths import runtime_dir

WARN_STREAK = 3
BLOCK_STREAK = 4
FILE_THRASH_LIMIT = 5

NORM_RE = re.compile(
    r"(?:\b0x[0-9a-f]+\b|\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}[^\s]*|\bline\s+\d+\b|:\d+(?::\d+)?|\b\d{5,}\b)",
    re.IGNORECASE,
)
FAIL_RE = re.compile(
    r"(?:error:|failed|exception|traceback|assertionerror|not ok|exit code [1-9]|command failed|syntaxerror|typeerror|enoent)",
    re.IGNORECASE,
)
TEST_CMD_RE = re.compile(
    r"\b(?:pytest|jest|vitest|cargo\s+test|go\s+test|node\s+--test|npm\s+test|pnpm\s+test|tsc|mypy|ruff|eslint|biome)\b",
    re.IGNORECASE,
)


def state_dir() -> Path:
    return runtime_dir() / "loop-breaker"


def clean_id(raw: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]", "_", str(raw or "default"))[:80]


def state_file(session_id: str, agent_id: str = "main") -> Path:
    return state_dir() / f"{clean_id(session_id)}-{clean_id(agent_id)}.json"


def normalize_error(text: str) -> str:
    lines = [l.strip() for l in (text or "").splitlines() if l.strip()]
    picked = [l for l in lines if FAIL_RE.search(l)][:3] or lines[:2]
    joined = " | ".join(picked)[:300]
    return re.sub(r"\s+", " ", NORM_RE.sub("#", joined)).strip().lower()


def load_state(path: Path) -> dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return data
    except (OSError, ValueError):
        return {"errorStreaks": {}, "fileEdits": {}, "lastHash": None, "updatedAt": 0}
    return {"errorStreaks": {}, "fileEdits": {}, "lastHash": None, "updatedAt": 0}


def save_state(path: Path, state: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(state), encoding="utf-8")
    try:
        os.replace(tmp, path)
    except OSError:
        tmp.unlink(missing_ok=True)


def observe_tool(
    session_id: str,
    tool_name: str,
    tool_input: dict[str, Any] | None = None,
    tool_response: Any = None,
    agent_id: str = "main",
) -> dict[str, Any]:
    inp = tool_input if isinstance(tool_input, dict) else {}
    resp_text = tool_response if isinstance(tool_response, str) else json.dumps(tool_response or "")
    sf = state_file(session_id, agent_id)
    st = load_state(sf)
    st["updatedAt"] = int(time.time())

    if tool_name in ("Write", "Edit", "MultiEdit", "write_file", "edit_file"):
        fp = str(inp.get("file_path") or inp.get("Path") or "").strip().lower()
        if fp:
            cnt = int(st["fileEdits"].get(fp, 0)) + 1
            st["fileEdits"][fp] = cnt
            save_state(sf, st)
            if cnt >= FILE_THRASH_LIMIT and st.get("errorStreaks"):
                return {
                    "action": "block",
                    "edits": cnt,
                    "reason": f"LOOP BREAKER: edited {Path(fp).name} {cnt}x without passing checks. Stop editing, inspect root cause, or escalate.",
                }
        return {"action": "ok"}

    cmd_str = str(inp.get("command") or inp.get("CommandLine") or "")
    is_fail = bool(FAIL_RE.search(resp_text))
    if tool_name in ("Bash", "PowerShell", "run_command") and TEST_CMD_RE.search(cmd_str) and not is_fail:
        st["errorStreaks"] = {}
        st["fileEdits"] = {}
        st["lastHash"] = None
        save_state(sf, st)
        return {"action": "reset"}

    if not is_fail:
        return {"action": "ok"}

    norm = normalize_error(resp_text)
    sig_hash = hashlib.sha256(f"{tool_name}:{norm}".encode()).hexdigest()[:12]
    streak = int(st["errorStreaks"].get(sig_hash, 0)) + 1
    st["errorStreaks"][sig_hash] = streak
    st["lastHash"] = sig_hash
    save_state(sf, st)

    if streak >= BLOCK_STREAK:
        return {
            "action": "block",
            "streak": streak,
            "sig": sig_hash,
            "reason": f"LOOP BREAKER ({streak}x identical failure in {tool_name}): '{norm[:120]}'. Halt retries, summarize blocker, and change approach.",
        }
    if streak >= WARN_STREAK:
        return {
            "action": "warn",
            "streak": streak,
            "sig": sig_hash,
            "reason": f"LOOP BREAKER WARNING ({streak}x same error in {tool_name}): '{norm[:120]}'. Next identical failure will block.",
        }
    return {"action": "ok", "streak": streak, "sig": sig_hash}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="sb_loop_breaker.py", description="shadibrain runaway loop circuit breaker")
    ap.add_argument("--session", required=True)
    ap.add_argument("--agent", default="main")
    ap.add_argument("--tool", required=True)
    ap.add_argument("--error", default="")
    ap.add_argument("--file", default="")
    ap.add_argument("--command", default="")
    args = ap.parse_args(argv)

    inp: dict[str, Any] = {}
    if args.file:
        inp["file_path"] = args.file
    if args.command:
        inp["command"] = args.command
    res = observe_tool(args.session, args.tool, inp, args.error, agent_id=args.agent)
    print(json.dumps(res))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
