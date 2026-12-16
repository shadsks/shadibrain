#!/usr/bin/env python3
"""Tests for boosters/sb_hook_bridge.py and boosters/sb_universal_hooks.py:
payload serialization in and out, the error boundary, per-stage fail-open and
fail-closed policy, timeouts that kill whole child process trees, and the
cross-host dispatcher.
"""

from __future__ import annotations

import io
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from typing import Any
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
BOOSTERS = REPO_ROOT / "boosters"
sys.path.insert(0, str(BOOSTERS))

import sb_hook_bridge as bridge
import sb_universal_hooks as universal

# Built at runtime so this test file never holds a literal credential.
FAKE_AWS_KEY = "AKIA" + "IOSFODNN7EXAMPLE"

# Grandchild: appends one byte to a heartbeat file every 50 ms until killed.
GRANDCHILD = (
    "import sys, time\n"
    "while True:\n"
    "    with open(sys.argv[1], 'a', encoding='utf-8') as fh:\n"
    "        fh.write('x')\n"
    "    time.sleep(0.05)\n"
)
# Child: starts the grandchild, then sleeps far past any test timeout.
CHILD = (
    "import subprocess, sys, time\n"
    f"subprocess.Popen([sys.executable, '-c', {GRANDCHILD!r}, sys.argv[1]])\n"
    "time.sleep(30)\n"
)
TREE_TIMEOUT_S = 1.5


def _raise(_payload: dict[str, Any]) -> bridge.HookResult:
    raise RuntimeError("boom")


def _sleep(_payload: dict[str, Any]) -> bridge.HookResult:
    time.sleep(2.0)
    return bridge.allow()


class _EnvCase(unittest.TestCase):
    """Isolated SHADIBRAIN_HOME and no inherited hook policy env vars."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        env = {
            "SHADIBRAIN_HOME": str(self.tmp / "sb-home"),
            "SHADIBRAIN_BOOSTERS": "1",
        }
        self._env = mock.patch.dict(os.environ, env)
        self._env.start()
        for key in ("SHADIBRAIN_HOOK_FAIL_CLOSED", "SHADIBRAIN_HOOK_TIMEOUT"):
            os.environ.pop(key, None)

    def tearDown(self) -> None:
        self._env.stop()
        self._tmp.cleanup()


class TestPayloadSerialization(_EnvCase):
    def test_parse_payload_accepts_bom_bytes_and_whitespace(self) -> None:
        raw = ("﻿  " + json.dumps({"tool_name": "Bash"}) + "\n").encode("utf-8")
        self.assertEqual(bridge.parse_payload(raw), {"tool_name": "Bash"})

    def test_parse_payload_turns_bad_input_into_empty_dict(self) -> None:
        for raw in (None, "", "   ", "not json", "[1, 2]", "42", b"\xff\xfe{", '{"a": '):
            with self.subTest(raw=raw):
                self.assertEqual(bridge.parse_payload(raw), {})

    def test_parse_payload_survives_deeply_nested_json(self) -> None:
        self.assertEqual(bridge.parse_payload("[" * 100_000), {})
        self.assertEqual(bridge.parse_payload('{"a":' * 50_000), {})

    def test_edit_blob_collects_multiedit_fields(self) -> None:
        blob = bridge.edit_blob({"content": "one", "edits": [{"new_string": "two"}, "junk", {"old_string": "x"}]})
        self.assertEqual(blob.splitlines(), ["one", "two"])

    def test_render_claude_pre_deny_uses_permission_decision(self) -> None:
        out = bridge.render_claude("pre-bash", bridge.deny("no"))
        self.assertEqual(out["hookSpecificOutput"]["permissionDecision"], "deny")
        self.assertEqual(out["hookSpecificOutput"]["hookEventName"], "PreToolUse")
        self.assertEqual(out["hookSpecificOutput"]["permissionDecisionReason"], "no")

    def test_render_claude_block_context_and_silent_allow(self) -> None:
        self.assertEqual(bridge.render_claude("stop", bridge.block("fix it")), {"decision": "block", "reason": "fix it"})
        ctx = bridge.render_claude("post-edit", bridge.allow("note"))
        self.assertEqual(ctx, {"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": "note"}})
        self.assertIsNone(bridge.render_claude("post-bash", bridge.allow()))
        self.assertIsNone(bridge.render_claude("stop", bridge.allow("ignored on stop")))

    def test_render_claude_caps_long_reasons(self) -> None:
        out = bridge.render_claude("post-bash", bridge.block("x" * 10_000))
        self.assertLessEqual(len(out["reason"]), bridge.MAX_HOOK_CTX)
        self.assertTrue(out["reason"].endswith("...(truncated)"))

    def _cli(self, stage: str, stdin: str, **env: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(BOOSTERS / "sb_hook_bridge.py"), stage],
            input=stdin,
            capture_output=True,
            text=True,
            encoding="utf-8",
            env={**os.environ, **env},
            timeout=30,
            check=False,
        )

    def test_cli_denies_secret_in_shell_command_with_exit_zero(self) -> None:
        payload = {"tool_name": "Bash", "tool_input": {"command": f"export AWS_ACCESS_KEY_ID={FAKE_AWS_KEY}"}}
        r = self._cli("pre-bash", json.dumps(payload))
        self.assertEqual(r.returncode, 0, r.stderr)
        out = json.loads(r.stdout)
        self.assertEqual(out["hookSpecificOutput"]["permissionDecision"], "deny")
        self.assertIn("aws_access_key", out["hookSpecificOutput"]["permissionDecisionReason"])
        self.assertNotIn(FAKE_AWS_KEY, r.stdout)

    def test_secret_past_200k_chars_is_still_denied(self) -> None:
        filler = "x = 1\n" * 40_000  # 240,000 chars of harmless code
        payload = {"tool_name": "Write", "tool_input": {"file_path": "a.py", "content": filler + f'KEY = "{FAKE_AWS_KEY}"\n'}}
        res = bridge.run_stage("pre-edit", payload)
        self.assertEqual(res["decision"], "deny")
        self.assertIn("aws_access_key", res["reason"])

    def test_cli_garbage_stdin_and_kill_switch_print_nothing(self) -> None:
        r = self._cli("pre-bash", "\x00{{not json")
        self.assertEqual((r.returncode, r.stdout), (0, ""))
        payload = json.dumps({"tool_name": "Bash", "tool_input": {"command": f"echo {FAKE_AWS_KEY}"}})
        r = self._cli("pre-bash", payload, SHADIBRAIN_BOOSTERS="0")
        self.assertEqual((r.returncode, r.stdout), (0, ""))


class TestErrorBoundaryAndPolicy(_EnvCase):
    def test_crash_in_pre_stage_fails_closed_by_default(self) -> None:
        with mock.patch.dict(bridge.HANDLERS, {"pre-edit": _raise}):
            res = bridge.run_stage("pre-edit", {})
        self.assertEqual(res["decision"], "deny")
        self.assertIn("fail-closed", res["reason"])
        self.assertEqual(res["error"], "RuntimeError: boom")

    def test_crash_in_post_stage_fails_open(self) -> None:
        with mock.patch.dict(bridge.HANDLERS, {"post-edit": _raise}):
            res = bridge.run_stage("post-edit", {})
        self.assertEqual(res["decision"], "allow")
        self.assertEqual(res["error"], "RuntimeError: boom")

    def test_policy_env_switches_stages(self) -> None:
        with mock.patch.dict(bridge.HANDLERS, {"pre-edit": _raise, "stop": _raise}):
            os.environ["SHADIBRAIN_HOOK_FAIL_CLOSED"] = ""
            self.assertEqual(bridge.run_stage("pre-edit", {})["decision"], "allow")
            os.environ["SHADIBRAIN_HOOK_FAIL_CLOSED"] = "stop, bogus-stage"
            self.assertEqual(bridge.fail_closed_stages(), frozenset({"stop"}))
            self.assertEqual(bridge.run_stage("stop", {})["decision"], "deny")
            self.assertEqual(bridge.run_stage("pre-edit", {})["decision"], "allow")

    def test_fail_closed_stop_never_blocks_while_the_host_is_continuing(self) -> None:
        os.environ["SHADIBRAIN_HOOK_FAIL_CLOSED"] = "stop"
        with mock.patch.dict(bridge.HANDLERS, {"stop": _raise}):
            for flag in ("stop_hook_active", "continuationActive"):
                with self.subTest(flag=flag):
                    res = bridge.run_stage("stop", {flag: True})
                    self.assertEqual(res["decision"], "allow")
                    self.assertEqual(res["error"], "RuntimeError: boom")
            self.assertEqual(bridge.run_stage("stop", {"stop_hook_active": False})["decision"], "deny")
        with mock.patch.dict(bridge.HANDLERS, {"stop": _sleep}):
            self.assertEqual(bridge.run_stage("stop", {"stop_hook_active": True}, timeout=0.2)["decision"], "allow")

    def test_unknown_stage_and_non_dict_result_allow(self) -> None:
        self.assertEqual(bridge.run_stage("no-such-stage", {}), bridge.allow())
        with mock.patch.dict(bridge.HANDLERS, {"post-bash": lambda _p: None}):
            self.assertEqual(bridge.run_stage("post-bash", {}), bridge.allow())

    def test_stage_timeout_env_is_validated(self) -> None:
        cases = {"": 3.0, "abc": 3.0, "0": 3.0, "-5": 3.0, "nan": 3.0, "0.5": 0.5, "999": bridge.MAX_STAGE_TIMEOUT_S}
        for raw, want in cases.items():
            with self.subTest(raw=raw):
                os.environ["SHADIBRAIN_HOOK_TIMEOUT"] = raw
                self.assertEqual(bridge.stage_timeout("pre-bash"), want)

    def test_hung_stage_times_out_fast_and_follows_policy(self) -> None:
        with mock.patch.dict(bridge.HANDLERS, {"pre-bash": _sleep, "post-bash": _sleep}):
            t0 = time.perf_counter()
            closed = bridge.run_stage("pre-bash", {}, timeout=0.2)
            opened = bridge.run_stage("post-bash", {}, timeout=0.2)
            elapsed = time.perf_counter() - t0
        self.assertLess(elapsed, 1.5)
        self.assertEqual(closed["decision"], "deny")
        self.assertEqual(closed["error"], "timed out after 0.2s")
        self.assertEqual(opened["decision"], "allow")
        self.assertEqual(opened["error"], "timed out after 0.2s")


class TestStdinCap(_EnvCase):
    """Oversized hook input is never read whole; it follows the stage's fail policy."""

    SMALL_CAP = 64

    def _main(self, module: Any, argv: list[str], stdin: str) -> str:
        out = io.StringIO()
        with mock.patch.object(bridge, "MAX_STDIN_BYTES", self.SMALL_CAP), mock.patch("sys.stdin", io.StringIO(stdin)), \
                redirect_stdout(out), redirect_stderr(io.StringIO()):
            self.assertEqual(module.main(argv), 0)
        return out.getvalue()

    def _big(self, tool: str) -> str:
        return json.dumps({"tool_name": tool, "tool_input": {"command": "echo " + "a" * 200}})

    def test_reader_stops_at_the_cap(self) -> None:
        with mock.patch.object(bridge, "MAX_STDIN_BYTES", self.SMALL_CAP):
            with self.assertRaises(bridge.PayloadTooLarge):
                bridge.read_stdin_payload(io.StringIO(self._big("Bash")))
            self.assertEqual(bridge.read_stdin_payload(io.StringIO('{"a": 1}')), {"a": 1})

    def test_bridge_denies_oversized_pre_stage_and_allows_post_stage(self) -> None:
        out = json.loads(self._main(bridge, ["pre-bash"], self._big("Bash")))
        self.assertEqual(out["hookSpecificOutput"]["permissionDecision"], "deny")
        self.assertIn("fail-closed", out["hookSpecificOutput"]["permissionDecisionReason"])
        self.assertEqual(self._main(bridge, ["post-bash"], self._big("Bash")), "")
        os.environ["SHADIBRAIN_HOOK_FAIL_CLOSED"] = "stop"
        self.assertEqual(self._main(bridge, ["stop"], self._big("Bash")), "")

    def test_bridge_caps_payload_file_too(self) -> None:
        pf = self.tmp / "payload.json"
        pf.write_text(self._big("Bash"), encoding="utf-8")
        out = json.loads(self._main(bridge, ["pre-bash", "--payload-file", str(pf)], ""))
        self.assertEqual(out["hookSpecificOutput"]["permissionDecision"], "deny")

    def test_universal_denies_oversized_pre_tool_in_host_schema(self) -> None:
        claude = json.loads(self._main(universal, ["claude", "pre-tool"], self._big("Bash")))
        self.assertEqual(claude["hookSpecificOutput"]["permissionDecision"], "deny")
        cursor = json.loads(self._main(universal, ["cursor", "before-shell"], self._big("Bash")))
        self.assertEqual(cursor["permission"], "deny")
        agy = json.loads(self._main(universal, ["agy", "pre-tool"], self._big("run_command")))
        self.assertEqual(agy["decision"], "deny")
        self.assertEqual(json.loads(self._main(universal, ["claude", "post-tool"], self._big("Bash"))), {})


class TestChildProcessKill(_EnvCase):
    def _assert_heartbeat_stopped(self, heartbeat: Path) -> None:
        self.assertTrue(heartbeat.is_file(), "grandchild never started; raise TREE_TIMEOUT_S on slow hosts")
        time.sleep(0.2)
        before = heartbeat.stat().st_size
        time.sleep(0.5)
        self.assertEqual(heartbeat.stat().st_size, before, "grandchild still running after the tree kill")

    def test_run_child_returns_completed_process(self) -> None:
        r = bridge.run_child([sys.executable, "-c", "print('hi')"], timeout=20, capture_output=True, text=True, check=False)
        self.assertEqual((r.returncode, r.stdout.strip()), (0, "hi"))

    def test_child_timeout_kills_the_whole_tree(self) -> None:
        heartbeat = self.tmp / "child-timeout.txt"
        t0 = time.perf_counter()
        with self.assertRaises(subprocess.TimeoutExpired):
            bridge.run_child([sys.executable, "-c", CHILD, str(heartbeat)], timeout=TREE_TIMEOUT_S)
        self.assertLess(time.perf_counter() - t0, TREE_TIMEOUT_S + 3.0)
        self._assert_heartbeat_stopped(heartbeat)

    def test_stage_timeout_kills_children_started_by_the_stage(self) -> None:
        heartbeat = self.tmp / "stage-timeout.txt"

        def spawn(_payload: dict[str, Any]) -> bridge.HookResult:
            bridge.run_child([sys.executable, "-c", CHILD, str(heartbeat)], timeout=60)
            return bridge.allow()

        with mock.patch.dict(bridge.HANDLERS, {"post-bash": spawn}):
            t0 = time.perf_counter()
            res = bridge.run_stage("post-bash", {}, timeout=TREE_TIMEOUT_S)
        self.assertLess(time.perf_counter() - t0, TREE_TIMEOUT_S + 3.0)
        self.assertEqual(res["decision"], "allow")
        self.assertIn("timed out", res["error"])
        self._assert_heartbeat_stopped(heartbeat)


class TestUniversalDispatch(_EnvCase):
    def test_unknown_host_or_event_and_non_tool_return_empty(self) -> None:
        self.assertEqual(universal.dispatch("nope", "pre-tool", {}), {})
        self.assertEqual(universal.dispatch("claude", "nope", {}), {})
        self.assertEqual(universal.dispatch("claude", "pre-tool", {"tool_name": "Read", "tool_input": {"file_path": "a"}}), {})

    def test_hosts_deny_secrets_in_their_own_schema(self) -> None:
        cmd = f"export AWS_ACCESS_KEY_ID={FAKE_AWS_KEY}"
        agy = universal.dispatch("agy", "pre-tool", {"toolCall": {"name": "run_command", "args": {"CommandLine": cmd}}})
        self.assertEqual(agy["decision"], "deny")
        cur = universal.dispatch("cursor", "before-shell", {"command": cmd})
        self.assertEqual(cur["permission"], "deny")
        self.assertIn("secret", cur["user_message"])
        gen = universal.dispatch("generic", "pre-tool", {"tool_name": "Bash", "tool_input": {"command": cmd}})
        self.assertEqual((gen["stage"], gen["decision"]), ("pre-bash", "deny"))

    def test_cursor_reports_guard_failure_not_a_secret(self) -> None:
        with mock.patch.dict(bridge.HANDLERS, {"pre-bash": _raise}):
            out = universal.dispatch("cursor", "before-shell", {"command": "ls"})
        self.assertEqual(out["permission"], "deny")
        self.assertIn("failed closed", out["user_message"])

    def test_host_adapter_crash_fails_open(self) -> None:
        with mock.patch.dict(universal.HOSTS, {"claude": lambda _e, _r: 1 / 0}):
            self.assertEqual(universal.dispatch("claude", "pre-tool", {}), {})

    def test_antigravity_post_tool_note_drains_once_on_pre_invoke(self) -> None:
        universal.queue_note("conv-1", "[ShadiBrain] remember this")
        first = universal.dispatch("antigravity", "pre-invoke", {"conversationId": "conv-1"})
        self.assertEqual(first["injectSteps"][0]["systemMessage"]["systemMessage"], "[ShadiBrain] remember this")
        self.assertEqual(universal.dispatch("antigravity", "pre-invoke", {"conversationId": "conv-1"}), {})


if __name__ == "__main__":
    unittest.main()
