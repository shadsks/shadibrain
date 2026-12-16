#!/usr/bin/env python3
"""ShadiBrain Booster: Hook Bridge (stdin/stdout JSON protocol adapter).

One small entry point that lets any agent host (Claude Code, Cursor, Antigravity,
or a plain shell script) run ShadiBrain's zero-token boosters as lifecycle hooks.

Stages (canonical names):
  pre-edit   before a file write/edit  -> secret DLP scan, deny on hardcoded credentials
  pre-bash   before a shell command    -> secret DLP scan, deny on hardcoded credentials
  post-edit  after a file write/edit   -> deterministic autofix + edit-thrash loop breaker
  post-bash  after a shell command     -> runaway-failure loop breaker + error squeeze
  stop       when the agent finishes   -> anti-slop / secret scan of the uncommitted diff

Protocol:
  stdin   one JSON object (UTF-8, optional BOM). Empty or invalid input -> {}.
  stdout  Claude Code hook JSON, or nothing when the result is a silent allow.
  exit    always 0 (the decision lives in the JSON, never in the exit code).

Kill switch: SHADIBRAIN_BOOSTERS=0 disables every stage in under 1 ms.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any, TextIO

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

MAX_HOOK_CTX = 2400
MAX_DLP_SCAN_CHARS = 200_000
STAGES = ("pre-edit", "pre-bash", "post-edit", "post-bash", "stop")
EDIT_TOOLS = frozenset({
    "Write", "Edit", "MultiEdit", "StrReplace",
    "write_file", "edit_file", "replace_file_content", "multi_replace_file_content", "write_to_file",
})
SHELL_TOOLS = frozenset({"Bash", "PowerShell", "run_command", "shell", "terminal"})
EDIT_CONTENT_KEYS = ("content", "new_string", "Content", "Replacement", "ReplacementContent", "CodeContent")
CLAUDE_EVENT = {
    "pre-edit": "PreToolUse",
    "pre-bash": "PreToolUse",
    "post-edit": "PostToolUse",
    "post-bash": "PostToolUse",
    "stop": "Stop",
}

HookResult = dict[str, Any]
StageHandler = Callable[[dict[str, Any]], HookResult]


def boosters_enabled() -> bool:
    return os.environ.get("SHADIBRAIN_BOOSTERS", "1") != "0"


def allow(context: str = "") -> HookResult:
    return {"decision": "allow", "context": context.strip()}


def deny(reason: str) -> HookResult:
    return {"decision": "deny", "reason": reason.strip(), "context": ""}


def block(reason: str) -> HookResult:
    return {"decision": "block", "reason": reason.strip(), "context": ""}


def parse_payload(raw: str | bytes | None) -> dict[str, Any]:
    """Parse one hook payload. Never raises: bad input becomes an empty dict."""
    if raw is None:
        return {}
    text = raw.decode("utf-8", errors="replace") if isinstance(raw, bytes) else str(raw)
    text = text.lstrip("\ufeff").strip()
    if not text:
        return {}
    try:
        obj = json.loads(text)
    except ValueError:
        return {}
    return obj if isinstance(obj, dict) else {}


def read_stdin_payload(stream: TextIO | None = None) -> dict[str, Any]:
    src = stream if stream is not None else sys.stdin
    try:
        if hasattr(src, "isatty") and src.isatty():
            return {}
        return parse_payload(src.read())
    except (OSError, ValueError):
        return {}


def _tool_input(payload: dict[str, Any]) -> dict[str, Any]:
    inp = payload.get("tool_input")
    return inp if isinstance(inp, dict) else {}


def _cwd(payload: dict[str, Any]) -> Path:
    return Path(str(payload.get("cwd") or ".")).resolve()


def _cap(text: str, limit: int = MAX_HOOK_CTX) -> str:
    clean = (text or "").strip()
    if len(clean) <= limit:
        return clean
    return clean[: limit - 16].rstrip() + "\n...(truncated)"


def edit_blob(tool_input: dict[str, Any]) -> str:
    """Collect every new-content field an edit tool might carry (incl. MultiEdit edits[])."""
    parts = [str(tool_input.get(k) or "") for k in EDIT_CONTENT_KEYS]
    edits = tool_input.get("edits")
    if isinstance(edits, list):
        parts.extend(str(e.get("new_string") or "") for e in edits if isinstance(e, dict))
    return "\n".join(p for p in parts if p)


def scan_secrets(text: str) -> list[dict[str, str]]:
    """Line-by-line secret DLP using the shared pre-commit rule set (masked previews only)."""
    import sb_git_precommit as precommit

    hits: list[dict[str, str]] = []
    for line in (text or "")[:MAX_DLP_SCAN_CHARS].splitlines():
        hits.extend(precommit.scan_dlp_line(line))
        if len(hits) >= 5:
            break
    return hits


def _dlp_reason(kind: str, hits: list[dict[str, str]]) -> str:
    rules = ", ".join(sorted({h["rule"] for h in hits}))
    return (
        f"[ShadiBrain DLP] Blocked hardcoded secret in {kind} ({rules}). "
        "Read it from an environment variable or a secret manager instead."
    )


def handle_pre_edit(payload: dict[str, Any]) -> HookResult:
    blob = edit_blob(_tool_input(payload))
    if len(blob) < 16:
        return allow()
    hits = scan_secrets(blob)
    return deny(_dlp_reason("file edit", hits)) if hits else allow()


def handle_pre_bash(payload: dict[str, Any]) -> HookResult:
    inp = _tool_input(payload)
    cmd = str(inp.get("command") or inp.get("CommandLine") or "")
    if not cmd.strip():
        return allow()
    hits = scan_secrets(cmd)
    return deny(_dlp_reason("shell command", hits)) if hits else allow()


def _observe_loop(payload: dict[str, Any], tool_name: str) -> str:
    import sb_loop_breaker as loop_breaker

    obs = loop_breaker.observe_tool(
        str(payload.get("session_id") or "default"),
        tool_name,
        _tool_input(payload),
        payload.get("tool_response"),
        agent_id=str(payload.get("agent_id") or "main"),
    )
    if obs.get("action") in ("warn", "block") and obs.get("reason"):
        return f"[ShadiBrain Loop Breaker] {obs['reason']}"
    return ""


def handle_post_edit(payload: dict[str, Any]) -> HookResult:
    inp = _tool_input(payload)
    notes: list[str] = []
    raw_path = str(inp.get("file_path") or inp.get("Path") or inp.get("path") or "").strip()
    if raw_path and os.environ.get("SHADIBRAIN_AUTOFIX", "1") != "0":
        fp = Path(raw_path)
        fp = fp if fp.is_absolute() else (_cwd(payload) / fp)
        if fp.is_file():
            import sb_autofix as autofix

            res = autofix.autofix_file(fp, timeout=3.5)
            if res.get("fixed"):
                notes.append(f"[ShadiBrain Autofix] auto-formatted {fp.name} with {res.get('tool')}")
            elif res.get("errors"):
                notes.append("[ShadiBrain Autofix] remaining lint:\n" + "\n".join(res["errors"][:6]))
    loop_note = _observe_loop(payload, str(payload.get("tool_name") or "Edit"))
    if loop_note:
        notes.append(loop_note)
    return allow("\n".join(notes))


def handle_post_bash(payload: dict[str, Any]) -> HookResult:
    notes: list[str] = []
    loop_note = _observe_loop(payload, str(payload.get("tool_name") or "Bash"))
    if loop_note:
        notes.append(loop_note)
        resp = payload.get("tool_response")
        resp_text = resp if isinstance(resp, str) else json.dumps(resp or "")
        if len(resp_text.splitlines()) > 30:
            import sb_autofix as autofix

            squeezed = autofix.squeeze_errors(resp_text, max_lines=8)
            if squeezed:
                notes.append("[ShadiBrain Error Squeeze]\n" + "\n".join(squeezed))
    return allow("\n".join(notes))


def _git_diff_head(cwd: Path) -> str:
    if not (cwd / ".git").exists():
        return ""
    r = subprocess.run(
        ["git", "diff", "HEAD"],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        timeout=4.0,
        errors="replace",
        check=False,
    )
    return r.stdout if r.returncode == 0 else ""


def handle_stop(payload: dict[str, Any]) -> HookResult:
    # Never re-block while the host is already continuing because of this hook.
    if payload.get("stop_hook_active") or payload.get("continuationActive"):
        return allow()
    diff_text = _git_diff_head(_cwd(payload))
    if not diff_text.strip():
        return allow()
    import sb_shadow_sandbox as sandbox

    slop = sandbox.scan_diff_slop(diff_text)
    if slop.get("verdict") != "fail":
        return allow()
    top = "; ".join(
        f"{f['file']}:{f['line']} {f['rule']}"
        for f in slop["findings"]
        if f["severity"] in ("critical", "high")
    )[:400]
    return block(f"[ShadiBrain Stop Gate] Blocking findings in the uncommitted diff: {top}. Fix them before finishing.")


HANDLERS: dict[str, StageHandler] = {
    "pre-edit": handle_pre_edit,
    "pre-bash": handle_pre_bash,
    "post-edit": handle_post_edit,
    "post-bash": handle_post_bash,
    "stop": handle_stop,
}


def stage_for_tool(phase: str, tool_name: str) -> str | None:
    """Map a generic pre/post tool event to a canonical stage, or None when no booster applies."""
    if tool_name in EDIT_TOOLS:
        return f"{phase}-edit"
    if tool_name in SHELL_TOOLS:
        return f"{phase}-bash"
    return None


def run_stage(stage: str, payload: dict[str, Any]) -> HookResult:
    """Run one stage and never raise: any internal failure degrades to a silent allow."""
    handler = HANDLERS.get(stage)
    if handler is None:
        return allow()
    try:
        return handler(payload)
    except Exception as exc:  # noqa: BLE001 - hooks must never crash the host agent
        res = allow()
        res["error"] = f"{type(exc).__name__}: {exc}"
        return res


def render_claude(stage: str, result: HookResult) -> dict[str, Any] | None:
    """Render a canonical result as Claude Code hook JSON (None means print nothing)."""
    event = CLAUDE_EVENT.get(stage, "PostToolUse")
    decision = result.get("decision", "allow")
    if decision == "deny" and event == "PreToolUse":
        return {
            "hookSpecificOutput": {
                "hookEventName": event,
                "permissionDecision": "deny",
                "permissionDecisionReason": _cap(str(result.get("reason") or "")),
            }
        }
    if decision in ("deny", "block"):
        return {"decision": "block", "reason": _cap(str(result.get("reason") or ""))}
    ctx = _cap(str(result.get("context") or ""))
    if not ctx or event == "Stop":
        return None
    return {"hookSpecificOutput": {"hookEventName": event, "additionalContext": ctx}}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="sb_hook_bridge.py", description="ShadiBrain hook bridge (stdin JSON -> stdout JSON)")
    ap.add_argument("stage", choices=STAGES)
    ap.add_argument("--payload-file", default="", help="Read the payload from a file instead of stdin")
    ap.add_argument("--raw", action="store_true", help="Print the canonical result instead of Claude Code JSON")
    args = ap.parse_args(argv)

    if not boosters_enabled():
        return 0
    if args.payload_file:
        payload = parse_payload(Path(args.payload_file).read_bytes())
    else:
        payload = read_stdin_payload()

    result = run_stage(args.stage, payload)
    if result.get("error"):
        print(f"shadibrain hook-bridge: {args.stage} degraded ({result['error']})", file=sys.stderr)
    out = result if args.raw else render_claude(args.stage, result)
    if out:
        sys.stdout.write(json.dumps(out) + "\n")
        sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
