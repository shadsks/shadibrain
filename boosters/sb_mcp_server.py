#!/usr/bin/env python3
"""shadibrain Zero-Token Local Stdio MCP Server (Pure Python 3.11+ stdlib).

Exposes 2 ultra-compact tools (<350 tokens total schema overhead) over JSON-RPC 2.0 stdio:
  - shadibrain_list : list all 25 zero-token boosters and their subcommands
  - shadibrain_run  : run any booster (cmd, args, cwd) at 0 cloud LLM tokens (stdout capped <= 6,000 chars)
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
BOOST_CLI = HERE / "sb_boost.py"
MAX_OUT_CHARS = 6000
SERVER_INFO = {"name": "shadibrain-boosters", "version": "1.2.0"}

TOOLS = [
    {
        "name": "shadibrain_list",
        "description": "List all 25 shadibrain zero-token local boosters and subcommands.",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "shadibrain_run",
        "description": (
            "Run any of the 25 shadibrain zero-token local boosters (0 LLM tokens, CPU-only). "
            "Call shadibrain_list for subcommand flags."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "cmd": {
                    "type": "string",
                    "description": (
                        "Booster command: index | query | blast | pack | contracts | memory | loop | "
                        "cache-audit | skills | autofix | codemod | precommit | sandbox | evict | "
                        "hook-bridge | hooks | bandit | brief | graph-daemon | nervous | telemetry | "
                        "replay | auto-refine | inkling-jobs | inkling-triage"
                    ),
                },
                "args": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Optional CLI arguments for the booster.",
                },
                "cwd": {
                    "type": "string",
                    "description": "Optional working directory (defaults to current working directory).",
                },
            },
            "required": ["cmd"],
            "additionalProperties": False,
        },
    },
]


def _run_boost(cmd: str, args: list[str] | None = None, cwd: str | None = None) -> tuple[bool, str]:
    argv = [sys.executable, str(BOOST_CLI), cmd, *(str(a) for a in (args or []))]
    run_cwd = cwd if cwd and Path(cwd).is_dir() else None
    try:
        # stdin=DEVNULL: our own stdin is the JSON-RPC stream; a stdin-reading booster must never inherit it.
        r = subprocess.run(
            argv,
            cwd=run_cwd,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=20.0,
            errors="replace",
            check=False,
        )
        out = (r.stdout or "").strip()
        err = (r.stderr or "").strip()
        combined = out if not err else (f"{out}\n[stderr]\n{err}" if out else err)
        if len(combined) > MAX_OUT_CHARS:
            combined = combined[: MAX_OUT_CHARS - 20].rstrip() + "\n...(truncated)"
        return r.returncode == 0, combined or f"(exit {r.returncode})"
    except subprocess.TimeoutExpired:
        return False, "shadibrain booster timed out after 20s"
    except (OSError, subprocess.SubprocessError) as exc:
        return False, f"shadibrain booster error: {exc}"


def handle_request(req: dict[str, Any]) -> dict[str, Any] | None:
    method = req.get("method")
    req_id = req.get("id")
    params = req.get("params") if isinstance(req.get("params"), dict) else {}

    if req_id is None and str(method or "").startswith("notifications/"):
        return None

    if method == "initialize":
        proto = str(params.get("protocolVersion") or "2024-11-05")
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": proto,
                "capabilities": {"tools": {}},
                "serverInfo": SERVER_INFO,
            },
        }

    if method == "ping":
        return {"jsonrpc": "2.0", "id": req_id, "result": {}}

    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS}}

    if method == "tools/call":
        tname = str(params.get("name") or "")
        targs = params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
        if tname == "shadibrain_list":
            ok, text = _run_boost("--help")
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {"content": [{"type": "text", "text": text}], "isError": not ok},
            }
        if tname == "shadibrain_run":
            cmd = str(targs.get("cmd") or "").strip()
            if not cmd:
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {"content": [{"type": "text", "text": "Missing required 'cmd'"}], "isError": True},
                }
            ok, text = _run_boost(cmd, targs.get("args") or [], targs.get("cwd"))
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {"content": [{"type": "text", "text": text}], "isError": not ok},
            }
        return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"Unknown tool: {tname}"}}

    if req_id is not None:
        return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"Method not found: {method}"}}
    return None


def main() -> int:
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line or line.lower().startswith("content-length:"):
            continue
        try:
            req = json.loads(line)
        except ValueError:
            continue
        if not isinstance(req, dict):
            continue
        resp = handle_request(req)
        if resp is not None:
            sys.stdout.write(json.dumps(resp) + "\n")
            sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
