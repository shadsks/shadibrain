#!/usr/bin/env python3
"""shadibrain Zero-Token Local Stdio MCP Server (Pure Python 3.11+ stdlib).

Exposes 2 ultra-compact tools (<350 tokens total schema overhead) over JSON-RPC 2.0 stdio:
  - shadibrain_list : list all 25 zero-token boosters and their subcommands
  - shadibrain_run  : run any booster (cmd, args, cwd) at 0 cloud LLM tokens (stdout capped <= 6,000 chars)

Dispatches boosters in-process with cached module imports and isolated stdio/cwd to avoid
per-call Python subprocess startup overhead (~80-150ms -> <2ms warm). Set
SHADIBRAIN_MCP_SUBPROCESS=1 to force legacy subprocess execution.
"""

from __future__ import annotations

import importlib
import io
import json
import os
import subprocess
import sys
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import sb_boost

BOOST_CLI = HERE / "sb_boost.py"
MAX_OUT_CHARS = 6000
SERVER_INFO = {"name": "shadibrain-boosters", "version": "1.2.0"}

_MOD_CACHE: dict[str, Any] = {}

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


def _format_output(rc: int, stdout_text: str, stderr_text: str) -> tuple[bool, str]:
    out = (stdout_text or "").strip()
    err = (stderr_text or "").strip()
    combined = out if not err else (f"{out}\n[stderr]\n{err}" if out else err)
    if len(combined) > MAX_OUT_CHARS:
        combined = combined[: MAX_OUT_CHARS - 20].rstrip() + "\n...(truncated)"
    return rc == 0, combined or f"(exit {rc})"


def _run_boost_subprocess(cmd: str, args: list[str] | None = None, cwd: str | None = None) -> tuple[bool, str]:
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
        return _format_output(r.returncode, r.stdout, r.stderr)
    except subprocess.TimeoutExpired:
        return False, "shadibrain booster timed out after 20s"
    except (OSError, subprocess.SubprocessError) as exc:
        return False, f"shadibrain booster error: {exc}"


def _run_boost_inprocess(cmd: str, args: list[str] | None = None, cwd: str | None = None) -> tuple[bool, str]:
    if cmd in ("-h", "--help", "list"):
        return _format_output(0, (sb_boost.__doc__ or "").strip(), "")

    entry = sb_boost.DISPATCH.get(cmd)
    if not entry:
        err = f"Unknown booster command: {cmd}\n\n{(sb_boost.__doc__ or '').strip()}"
        return _format_output(2, "", err)

    mod_name, prefix = entry
    mod = _MOD_CACHE.get(mod_name)
    if mod is None:
        mod = importlib.import_module(mod_name)
        _MOD_CACHE[mod_name] = mod

    call_args = [*prefix, *(str(a) for a in (args or []))]
    out_buf = io.StringIO()
    err_buf = io.StringIO()
    prev_stdin = sys.stdin
    prev_cwd: str | None = None
    run_cwd = cwd if cwd and Path(cwd).is_dir() else None

    rc = 0
    try:
        # Isolate stdin so stdin-reading boosters (e.g. hooks) never touch the JSON-RPC stream.
        sys.stdin = io.StringIO("")
        if run_cwd:
            prev_cwd = os.getcwd()
            os.chdir(run_cwd)
        with redirect_stdout(out_buf), redirect_stderr(err_buf):
            try:
                ret = mod.main(call_args)
                rc = int(ret) if ret is not None else 0
            except SystemExit as exc:
                code = exc.code
                if code is None:
                    rc = 0
                elif isinstance(code, int):
                    rc = code
                else:
                    err_buf.write(str(code) + "\n")
                    rc = 1
    except Exception as exc:
        err_buf.write(f"shadibrain booster error: {exc}\n")
        rc = 1
    finally:
        sys.stdin = prev_stdin
        if prev_cwd is not None:
            try:
                os.chdir(prev_cwd)
            except OSError as exc:
                err_buf.write(f"shadibrain cwd restore error: {exc}\n")

    return _format_output(rc, out_buf.getvalue(), err_buf.getvalue())


def _run_boost(cmd: str, args: list[str] | None = None, cwd: str | None = None) -> tuple[bool, str]:
    if os.environ.get("SHADIBRAIN_MCP_SUBPROCESS") == "1":
        return _run_boost_subprocess(cmd, args, cwd)
    return _run_boost_inprocess(cmd, args, cwd)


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
