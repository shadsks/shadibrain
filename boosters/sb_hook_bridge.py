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
          Input over MAX_STDIN_BYTES (8 MB) is never read whole: it follows the stage's
          fail policy (fail-closed stages deny), except stop, which allows.
  stdout  Claude Code hook JSON, or nothing when the result is a silent allow.
  exit    always 0 (the decision lives in the JSON, never in the exit code).

Guard policy (per stage):
  Every stage runs under a timeout. Child processes a stage starts (git, formatters)
  run in their own process group and the whole tree is killed when either the child
  or the stage times out. A stage that crashes or times out then follows its policy:
  fail-closed stages deny the action, fail-open stages allow it silently.
  SHADIBRAIN_HOOK_FAIL_CLOSED  comma list of fail-closed stages (default: pre-edit,pre-bash;
                               set it to an empty string to fail open everywhere)
  SHADIBRAIN_HOOK_TIMEOUT      seconds, overrides every per-stage timeout (max 60)

Kill switch: SHADIBRAIN_BOOSTERS=0 disables every stage in under 1 ms.
"""

from __future__ import annotations

import argparse
import json
import os
import signal
import subprocess
import sys
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any, BinaryIO, TextIO

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

MAX_HOOK_CTX = 2400
MAX_STDIN_BYTES = 8 * 1024 * 1024  # real hook payloads are KBs; more is broken or hostile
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

STAGE_TIMEOUT_S = {
    "pre-edit": 3.0,
    "pre-bash": 3.0,
    "post-edit": 8.0,
    "post-bash": 4.0,
    "stop": 8.0,
}
MAX_STAGE_TIMEOUT_S = 60.0
DEFAULT_FAIL_CLOSED = "pre-edit,pre-bash"
CHILD_REAP_TIMEOUT_S = 2.0
GIT_DIFF_TIMEOUT_S = 4.0
AUTOFIX_TIMEOUT_S = 3.5

# Live child processes -> ident of the stage thread that started them.
_CHILDREN: dict[subprocess.Popen[str], int] = {}
_CHILDREN_LOCK = threading.Lock()

HookResult = dict[str, Any]
StageHandler = Callable[[dict[str, Any]], HookResult]


class PayloadTooLarge(Exception):
    """Hook input over MAX_STDIN_BYTES. The rest of it is never read."""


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
    except (ValueError, RecursionError):
        # RecursionError: deeply nested input such as "[[[[...". Untrusted stdin must never crash the hook.
        return {}
    return obj if isinstance(obj, dict) else {}


def read_capped(src: BinaryIO | TextIO) -> str | bytes:
    """Read at most MAX_STDIN_BYTES. Raises PayloadTooLarge when there is more."""
    data = src.read(MAX_STDIN_BYTES + 1)
    if len(data) > MAX_STDIN_BYTES:
        raise PayloadTooLarge(f"payload over {MAX_STDIN_BYTES} bytes")
    return data


def read_stdin_payload(stream: TextIO | None = None) -> dict[str, Any]:
    """Parse the hook payload on stdin. Raises PayloadTooLarge; any other bad input is {}."""
    src = stream if stream is not None else sys.stdin
    try:
        if hasattr(src, "isatty") and src.isatty():
            return {}
        # Read the binary buffer when there is one, so the cap counts bytes, not characters.
        return parse_payload(read_capped(getattr(src, "buffer", src)))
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
    """Line-by-line secret DLP using the shared pre-commit rule set (masked previews only).

    Scans the whole text: a prefix cap would let a secret hide past it. Input size is
    bounded by MAX_STDIN_BYTES and the scan by the stage timeout (fail-closed for pre stages).
    """
    import sb_git_precommit as precommit

    hits: list[dict[str, str]] = []
    for line in (text or "").splitlines():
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

            res = autofix.autofix_file(fp, timeout=AUTOFIX_TIMEOUT_S, runner=run_child)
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
    r = run_child(["git", "diff", "HEAD"], cwd=str(cwd), timeout=GIT_DIFF_TIMEOUT_S)
    return r.stdout if r.returncode == 0 else ""


def host_continuing(payload: dict[str, Any]) -> bool:
    """True when the host already continues because of a stop hook: blocking again loops forever."""
    return bool(payload.get("stop_hook_active") or payload.get("continuationActive"))


def handle_stop(payload: dict[str, Any]) -> HookResult:
    if host_continuing(payload):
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


# ---------------------------------------------------------------- Timeout guard + policy


def _taskkill() -> str:
    root = os.environ.get("SystemRoot", "").strip()
    exe = Path(root) / "System32" / "taskkill.exe" if root else None
    return str(exe) if exe and exe.is_file() else "taskkill"


def kill_tree(proc: subprocess.Popen[str]) -> None:
    """Kill a child and every process it started (POSIX process group, Windows taskkill /T)."""
    try:
        if os.name == "nt":
            subprocess.run(
                [_taskkill(), "/F", "/T", "/PID", str(proc.pid)],
                capture_output=True,
                timeout=CHILD_REAP_TIMEOUT_S,
                check=False,
            )
        else:
            os.killpg(proc.pid, signal.SIGKILL)
    except (OSError, subprocess.SubprocessError) as exc:
        print(f"shadibrain hook-bridge: tree kill of pid {proc.pid} failed ({exc}); killing the child only", file=sys.stderr)
    try:
        proc.kill()
    except OSError:
        pass  # already exited


def _reap(proc: subprocess.Popen[str]) -> None:
    try:
        proc.communicate(timeout=CHILD_REAP_TIMEOUT_S)
    except subprocess.TimeoutExpired:
        # A detached grandchild still holds the pipe; the caller raises its own timeout anyway.
        print(f"shadibrain hook-bridge: pid {proc.pid} did not release its pipes after kill", file=sys.stderr)


def run_child(cmd: list[str], cwd: str | None = None, timeout: float = GIT_DIFF_TIMEOUT_S, **_compat: Any) -> subprocess.CompletedProcess[str]:
    """subprocess.run stand-in whose timeout kills the whole process tree.

    Extra keyword arguments (capture_output, text, check) are accepted for call
    compatibility with subprocess.run: output is always captured as UTF-8 text.
    """
    group = {"start_new_session": True} if os.name != "nt" else {}
    proc = subprocess.Popen(
        cmd,
        cwd=cwd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        **group,
    )
    with _CHILDREN_LOCK:
        _CHILDREN[proc] = threading.get_ident()
    try:
        out, err = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        kill_tree(proc)
        _reap(proc)
        raise
    finally:
        with _CHILDREN_LOCK:
            _CHILDREN.pop(proc, None)
    return subprocess.CompletedProcess(cmd, proc.returncode, out, err)


def kill_children(owner: int) -> int:
    """Kill every live child started by the stage thread `owner`. Returns how many were killed."""
    with _CHILDREN_LOCK:
        procs = [p for p, tid in _CHILDREN.items() if tid == owner]
    for proc in procs:
        kill_tree(proc)
    return len(procs)


def fail_closed_stages() -> frozenset[str]:
    raw = os.environ.get("SHADIBRAIN_HOOK_FAIL_CLOSED", DEFAULT_FAIL_CLOSED)
    return frozenset(s.strip() for s in raw.split(",") if s.strip() in STAGES)


def stage_timeout(stage: str) -> float:
    default = STAGE_TIMEOUT_S.get(stage, 5.0)
    raw = os.environ.get("SHADIBRAIN_HOOK_TIMEOUT", "").strip()
    try:
        val = float(raw) if raw else default
    except ValueError:
        return default
    return min(val, MAX_STAGE_TIMEOUT_S) if val > 0 else default  # NaN and <= 0 fall back


def stage_failure(stage: str, error: str, payload: dict[str, Any] | None = None) -> HookResult:
    """Apply the stage policy after a crash or timeout. A continuing stop never blocks again."""
    looping = stage == "stop" and host_continuing(payload or {})
    if stage in fail_closed_stages() and not looping:
        res = deny(
            f"[ShadiBrain Guard] {stage} check could not finish ({error}), so the action is blocked (fail-closed). "
            "Retry, or remove the stage from SHADIBRAIN_HOOK_FAIL_CLOSED to fail open."
        )
    else:
        res = allow()
    res["error"] = error
    return res


def oversized_result(stage: str, error: str) -> HookResult:
    """Apply the stage policy to input over MAX_STDIN_BYTES (the payload was never parsed)."""
    if stage == "stop":
        # An unread payload cannot show the host's loop flag, so a block here could loop forever.
        return {**allow(), "error": error}
    return stage_failure(stage, error)


def run_stage(stage: str, payload: dict[str, Any], timeout: float | None = None) -> HookResult:
    """Run one stage under its timeout. Never raises: a crash or timeout follows the stage policy."""
    handler = HANDLERS.get(stage)
    if handler is None:
        return allow()
    limit = stage_timeout(stage) if timeout is None else timeout
    box: dict[str, Any] = {}

    def target() -> None:
        try:
            box["result"] = handler(payload)
        except Exception as exc:  # noqa: BLE001 - hooks must never crash the host agent
            box["error"] = f"{type(exc).__name__}: {exc}"

    worker = threading.Thread(target=target, name=f"shadibrain-{stage}", daemon=True)
    worker.start()
    worker.join(limit)
    if worker.is_alive():
        # ponytail: Python cannot stop a thread. Its children die here; the thread itself ends
        # with the hook process (daemon). A long-lived in-process caller keeps the stray thread.
        if worker.ident is not None:
            kill_children(worker.ident)
        return stage_failure(stage, f"timed out after {limit:g}s", payload)
    if "error" in box:
        return stage_failure(stage, str(box["error"]), payload)
    result = box.get("result")
    return result if isinstance(result, dict) else allow()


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
    try:
        if args.payload_file:
            with open(args.payload_file, "rb") as fh:
                payload = parse_payload(read_capped(fh))
        else:
            payload = read_stdin_payload()
    except PayloadTooLarge as exc:
        result = oversized_result(args.stage, str(exc))
    else:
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
