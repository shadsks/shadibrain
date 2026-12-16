#!/usr/bin/env python3
"""ShadiBrain Booster: Universal Cross-Host Lifecycle Hook Dispatcher.

One command wires ShadiBrain's zero-token guards into several agent hosts:

  python sb_universal_hooks.py <host> <event>   (payload JSON on stdin)

Hosts and the native events they send:
  claude       pre-tool, post-tool, stop                (Claude Code hook JSON)
  antigravity  pre-tool, post-tool, pre-invoke, stop    (camelCase protojson, alias: agy)
  cursor       before-shell, pre-tool, after-edit, after-shell, stop   (Cursor hooks v1)
  generic      pre-tool, post-tool, stop                (canonical ShadiBrain result JSON)

Every host event is normalized to one canonical stage (pre-edit, pre-bash,
post-edit, post-bash, stop) and handled by sb_hook_bridge.run_stage, so the
security and loop-breaking logic lives in exactly one place. The output is then
rendered back in the host's own schema. Unknown hosts or events print `{}`.

Every stage runs under the bridge's timeout guard and per-stage policy
(SHADIBRAIN_HOOK_TIMEOUT, SHADIBRAIN_HOOK_FAIL_CLOSED; see sb_hook_bridge).
A stage that crashes or times out is reported on stderr. A fail-closed stage
denies in the host's schema; a fail-open stage allows. A crash in the host
adapter itself (outside any stage) fails open and prints `{}`.
Input over the bridge's stdin cap is never read whole: a pre-tool event follows the
pre stage policy in the host's schema, every other event prints `{}`.

Kill switch: SHADIBRAIN_BOOSTERS=0.
"""

from __future__ import annotations

import json
import sys
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import sb_hook_bridge as bridge
from _paths import runtime_dir

NOTE_TTL_SECONDS = 300.0
MAX_NOTES = 6
MAX_NOTE_CHARS = 1200
HOST_ALIASES = {"agy": "antigravity", "claude-code": "claude"}
PRE_TOOL_EVENTS = frozenset({"pre-tool", "before-shell"})

HostPayload = dict[str, Any]
HostOutput = dict[str, Any]


def normalize_host(host: str) -> str:
    low = (host or "").strip().lower()
    return HOST_ALIASES.get(low, low)


def canonical_payload(
    session_id: str,
    cwd: str,
    tool_name: str = "",
    tool_input: dict[str, Any] | None = None,
    tool_response: Any = None,
    **extra: Any,
) -> dict[str, Any]:
    """Build the single payload shape every bridge stage understands."""
    out: dict[str, Any] = {
        "session_id": session_id or "default",
        "cwd": cwd or ".",
        "tool_name": tool_name,
        "tool_input": tool_input if isinstance(tool_input, dict) else {},
    }
    if tool_response is not None:
        out["tool_response"] = tool_response
    out.update(extra)
    return out


# ---------------------------------------------------------------- Antigravity note queue
# Antigravity only lets PreInvocation hooks inject text into the model turn, so
# post-tool notes are queued on disk and drained on the next pre-invoke event.


def _clean_id(raw: str) -> str:
    return "".join(ch if ch.isalnum() or ch in "._-" else "_" for ch in str(raw or "default"))[:80]


def _notes_path(conv_id: str) -> Path:
    return runtime_dir() / "host-notes" / f"{_clean_id(conv_id)}.json"


def queue_note(conv_id: str, note: str) -> None:
    clean = (note or "").strip()
    if not clean:
        return
    p = _notes_path(conv_id)
    p.parent.mkdir(parents=True, exist_ok=True)
    notes: list[str] = []
    try:
        cur = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(cur, dict) and isinstance(cur.get("notes"), list):
            notes = [str(n) for n in cur["notes"]]
    except (OSError, ValueError):
        notes = []
    if clean[:MAX_NOTE_CHARS] not in notes:
        notes.append(clean[:MAX_NOTE_CHARS])
    tmp = p.with_name(p.name + ".tmp")
    tmp.write_text(json.dumps({"ts": time.time(), "notes": notes[-MAX_NOTES:]}), encoding="utf-8")
    tmp.replace(p)


def drain_notes(conv_id: str) -> str:
    p = _notes_path(conv_id)
    try:
        cur = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return ""
    try:
        p.unlink()
    except OSError:
        return ""
    if not isinstance(cur, dict) or (time.time() - float(cur.get("ts") or 0.0)) > NOTE_TTL_SECONDS:
        return ""
    return "\n".join(str(n) for n in (cur.get("notes") or []) if n)[:2200]


# ---------------------------------------------------------------- Shared helpers


def _stage(stage: str, payload: dict[str, Any]) -> bridge.HookResult:
    """Run one guarded bridge stage and report a crash or timeout on stderr."""
    result = bridge.run_stage(stage, payload)
    if result.get("error"):
        print(f"shadibrain universal-hooks: {stage} degraded ({result['error']})", file=sys.stderr)
    return result


def _run_tool_stage(phase: str, payload: dict[str, Any]) -> tuple[str | None, bridge.HookResult]:
    stage = bridge.stage_for_tool(phase, str(payload.get("tool_name") or ""))
    if stage is None:
        return None, bridge.allow()
    return stage, _stage(stage, payload)


def _reason(result: bridge.HookResult) -> str:
    return str(result.get("reason") or result.get("context") or "").strip()


# ---------------------------------------------------------------- Claude Code


def run_claude(event: str, raw: HostPayload) -> HostOutput:
    payload = canonical_payload(
        str(raw.get("session_id") or ""),
        str(raw.get("cwd") or "."),
        str(raw.get("tool_name") or ""),
        raw.get("tool_input") if isinstance(raw.get("tool_input"), dict) else {},
        raw.get("tool_response"),
        stop_hook_active=bool(raw.get("stop_hook_active")),
    )
    if event in ("pre-tool", "post-tool"):
        stage, result = _run_tool_stage("pre" if event == "pre-tool" else "post", payload)
        if stage is None:
            return {}
        return bridge.render_claude(stage, result) or {}
    if event == "stop":
        return bridge.render_claude("stop", _stage("stop", payload)) or {}
    return {}


# ---------------------------------------------------------------- Antigravity


def _agy_payload(raw: HostPayload) -> tuple[str, dict[str, Any]]:
    conv_id = str(raw.get("conversationId") or "agy-default")
    ws = raw.get("workspacePaths") if isinstance(raw.get("workspacePaths"), list) else []
    cwd = str(raw.get("cwd") or (ws[0] if ws else "."))
    tc = raw.get("toolCall") if isinstance(raw.get("toolCall"), dict) else {}
    args = tc.get("args") if isinstance(tc.get("args"), dict) else {}
    tool_input = dict(args)
    if "file_path" not in tool_input:
        tool_input["file_path"] = str(args.get("Path") or args.get("TargetFile") or args.get("AbsolutePath") or "")
    err = str(raw.get("error") or "")
    response = err if err else "Command exited with code 0"
    payload = canonical_payload(
        conv_id,
        cwd,
        str(tc.get("name") or ""),
        tool_input,
        response,
        continuationActive=bool(raw.get("continuationActive")),
    )
    return conv_id, payload


def run_antigravity(event: str, raw: HostPayload) -> HostOutput:
    conv_id, payload = _agy_payload(raw)
    if event == "pre-tool":
        _, result = _run_tool_stage("pre", payload)
        if result.get("decision") in ("deny", "block"):
            return {"decision": "deny", "reason": _reason(result)}
        return {"decision": "allow"}
    if event == "post-tool":
        _, result = _run_tool_stage("post", payload)
        queue_note(conv_id, str(result.get("context") or ""))
        return {}
    if event == "pre-invoke":
        notes = drain_notes(conv_id)
        if not notes:
            return {}
        # PreInvocation results accept only injectSteps + terminationBehavior.
        return {"injectSteps": [{"systemMessage": {"systemMessage": notes}}], "terminationBehavior": ""}
    if event == "stop":
        if raw.get("terminationReason") not in (None, "", "NO_TOOL_CALL"):
            return {}
        result = _stage("stop", payload)
        if result.get("decision") == "block":
            return {"decision": "continue", "reason": _reason(result)}
        return {}
    return {}


# ---------------------------------------------------------------- Cursor


def _cursor_base(raw: HostPayload) -> tuple[str, str]:
    session_id = str(raw.get("conversation_id") or raw.get("session_id") or "cursor-default")
    roots = raw.get("workspace_roots") if isinstance(raw.get("workspace_roots"), list) else []
    return session_id, str(raw.get("cwd") or (roots[0] if roots else "."))


def _cursor_permission(result: bridge.HookResult, user_msg: str) -> HostOutput:
    if result.get("decision") in ("deny", "block"):
        if result.get("error"):
            user_msg = "ShadiBrain guard could not finish its check and failed closed"
        return {"permission": "deny", "user_message": user_msg, "agent_message": _reason(result)}
    ctx = str(result.get("context") or "").strip()
    return {"permission": "allow", "agent_message": ctx} if ctx else {"permission": "allow"}


def run_cursor(event: str, raw: HostPayload) -> HostOutput:
    session_id, cwd = _cursor_base(raw)
    tool_input = raw.get("tool_input") if isinstance(raw.get("tool_input"), dict) else {}

    if event == "before-shell":
        cmd = str(raw.get("command") or tool_input.get("command") or "")
        payload = canonical_payload(session_id, cwd, "Bash", {"command": cmd})
        return _cursor_permission(_stage("pre-bash", payload), "ShadiBrain blocked a secret in a shell command")

    if event == "pre-tool":
        payload = canonical_payload(session_id, cwd, str(raw.get("tool_name") or ""), tool_input)
        stage, result = _run_tool_stage("pre", payload)
        if stage is None:
            return {"permission": "allow"}
        return _cursor_permission(result, "ShadiBrain blocked a secret in a file edit")

    if event == "after-edit":
        fp = str(raw.get("file_path") or tool_input.get("file_path") or "")
        payload = canonical_payload(session_id, cwd, "Edit", {"file_path": fp})
        ctx = str(_stage("post-edit", payload).get("context") or "").strip()
        return {"additional_context": ctx} if ctx else {}

    if event == "after-shell":
        out_txt = str(raw.get("output") or raw.get("stderr") or raw.get("tool_response") or "")
        payload = canonical_payload(session_id, cwd, "Bash", {"command": str(raw.get("command") or "")}, out_txt)
        ctx = str(_stage("post-bash", payload).get("context") or "").strip()
        return {"additional_context": ctx} if ctx else {}

    if event == "stop":
        if raw.get("loop_count"):
            return {}
        result = _stage("stop", canonical_payload(session_id, cwd))
        return {"followup_message": _reason(result)[:500]} if result.get("decision") == "block" else {}

    return {}


# ---------------------------------------------------------------- Generic


def run_generic(event: str, raw: HostPayload) -> HostOutput:
    payload = canonical_payload(
        str(raw.get("session_id") or ""),
        str(raw.get("cwd") or "."),
        str(raw.get("tool_name") or ""),
        raw.get("tool_input") if isinstance(raw.get("tool_input"), dict) else {},
        raw.get("tool_response"),
    )
    if event in ("pre-tool", "post-tool"):
        stage, result = _run_tool_stage("pre" if event == "pre-tool" else "post", payload)
        return {"stage": stage, **result} if stage else {}
    if event == "stop":
        return {"stage": "stop", **_stage("stop", payload)}
    return {}


HOSTS: dict[str, Callable[[str, HostPayload], HostOutput]] = {
    "claude": run_claude,
    "antigravity": run_antigravity,
    "cursor": run_cursor,
    "generic": run_generic,
}


def dispatch(host: str, event: str, raw: HostPayload) -> HostOutput:
    """Route one host event; never raises (hooks must not crash the host agent)."""
    runner = HOSTS.get(normalize_host(host))
    if runner is None:
        return {}
    try:
        return runner(event, raw)
    except Exception as exc:  # noqa: BLE001 - fail open at the host boundary
        print(f"shadibrain universal-hooks: {host}:{event} degraded ({type(exc).__name__}: {exc})", file=sys.stderr)
        return {}


def oversized_output(host: str, event: str, error: str) -> HostOutput:
    """Render the policy for input over the stdin cap in the host's own schema."""
    if event not in PRE_TOOL_EVENTS:
        return {}
    stage = "pre-bash" if event == "before-shell" else "pre-edit"  # tool unknown: the payload was never parsed
    result = bridge.oversized_result(stage, error)
    if result.get("decision") != "deny":
        return {}
    name = normalize_host(host)
    if name == "claude":
        return bridge.render_claude(stage, result) or {}
    if name == "antigravity":
        return {"decision": "deny", "reason": _reason(result)}
    if name == "cursor":
        return _cursor_permission(result, "")
    if name == "generic":
        return {"stage": stage, **result}
    return {}


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if not bridge.boosters_enabled():
        return 0
    if len(args) < 2 or args[0] in ("-h", "--help"):
        print(__doc__.strip())
        return 0
    try:
        raw = bridge.read_stdin_payload()
    except bridge.PayloadTooLarge as exc:
        print(f"shadibrain universal-hooks: {args[0]}:{args[1]} degraded ({exc})", file=sys.stderr)
        out = oversized_output(args[0], args[1], str(exc))
    else:
        out = dispatch(args[0], args[1], raw)
    sys.stdout.write(json.dumps(out) + "\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
