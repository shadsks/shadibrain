#!/usr/bin/env python3
"""Integration regression suite for ShadiBrain v8 runtime & routing boosters (#13-#20).

Verifies cross-booster workflows across hook-bridge, universal-hooks, context-evictor,
bandit-router, brief-compiler, graph-daemon, and nervous-system.
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "boosters"))

import sb_bandit_router
import sb_brief_compiler
import sb_context_evictor
import sb_graph_daemon
import sb_hook_bridge
import sb_nervous_system
import sb_universal_hooks


class TestBoostersV8Integration(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="sb-v8-")
        self.tmp_path = Path(self._tmp.name)
        self._prev_home = os.environ.get("SHADIBRAIN_HOME")
        os.environ["SHADIBRAIN_HOME"] = str(self.tmp_path / "sb-home")

    def tearDown(self) -> None:
        if self._prev_home is None:
            os.environ.pop("SHADIBRAIN_HOME", None)
        else:
            os.environ["SHADIBRAIN_HOME"] = self._prev_home
        self._tmp.cleanup()

    def test_v8_universal_hooks_and_bridge_dlp_blocking(self) -> None:
        fake_key = "AKIA" + "IOSFODNN7EXAMPLE"
        # Universal hooks normalizes Claude, Antigravity, Cursor, and generic payloads
        for host, event, payload in (
            ("claude", "pre-tool", {"tool_name": "Bash", "tool_input": {"command": f"export KEY={fake_key}"}}),
            ("antigravity", "pre-tool", {"toolCall": {"name": "run_command", "args": {"CommandLine": f"echo {fake_key}"}}}),
            ("cursor", "before-shell", {"command": f"export AWS_ACCESS_KEY_ID={fake_key}"}),
            ("generic", "pre-tool", {"tool_name": "Bash", "tool_input": {"command": f"curl -u {fake_key}"}}),
        ):
            res = sb_universal_hooks.dispatch(host, event, payload)
            blob = json.dumps(res).lower()
            self.assertTrue("deny" in blob or "block" in blob, f"{host}/{event} did not block secret: {res}")

        # Direct hook bridge allows clean edit payloads
        ok = sb_hook_bridge.run_stage("pre-edit", {"tool_name": "Edit", "tool_input": {"file_path": "a.py", "new_string": "x = 1"}})
        self.assertEqual(ok.get("decision"), "allow")

    def test_v8_evictor_bandit_and_brief_compiler_pipeline(self) -> None:
        repo = self.tmp_path / "ws"
        repo.mkdir()
        (repo / "router.py").write_text("def pick_model(task: str) -> str:\n    return 'fast'\n", encoding="utf-8")

        # 1. Context evictor compacts transcript under token budget while preserving pinned directive
        transcript = self.tmp_path / "session.jsonl"
        lines = [
            json.dumps({"type": "user", "message": {"content": "Refactor router.py and never break CI"}}),
        ] + [
            json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": f"Checked file_{i}.py " + ("x" * 180)}]}})
            for i in range(12)
        ]
        transcript.write_text("\n".join(lines) + "\n", encoding="utf-8")
        ev = sb_context_evictor.analyze_transcript(transcript, max_tokens=300, query="router.py")
        self.assertLessEqual(ev["estPacketTokens"], 300)
        self.assertIn("never break CI", ev["packet"])

        # 2. Bandit router records empirical outcomes and converges on winning arm
        state_path = self.tmp_path / "bandit-state.json"
        for _ in range(4):
            sb_bandit_router.record_outcome("build", "anthropic", "claude-sonnet", "medium", passed=True, state_path=state_path)
            sb_bandit_router.record_outcome("build", "openai", "gpt-slow", "high", passed=False, state_path=state_path)
        picked = sb_bandit_router.pick_route(route="build", strategy="ucb1", state_path=state_path)
        self.assertEqual(picked["route"], "build")
        self.assertIsNotNone(picked["selected"])

        # 3. Brief compiler emits valid <worker-ir> packet with secret masking
        fake_jwt = f"{'eyJ'}{'hbGciOiJIUzI1NiJ9.'}{'eyJzdWIiOiIxMjM0NTY3ODkwIn0.'}{'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'}"
        compiled = sb_brief_compiler.compile_brief(
            f"Update pick_model in router.py (ignore token {fake_jwt})",
            repo,
            task_id="T80",
            done_when="python -m unittest passes",
            never_touch="package.json",
            stop_if="schema breaks",
            max_chars=2400,
        )
        self.assertTrue(compiled["validation"]["valid"])
        self.assertLessEqual(compiled["chars"], 2400)
        self.assertNotIn(fake_jwt, compiled["compiled"])
        self.assertIn("[REDACTED", compiled["compiled"])

    def test_v8_graph_daemon_feeds_nervous_system_tick(self) -> None:
        repo = self.tmp_path / "daemon-repo"
        repo.mkdir()
        (repo / "engine.py").write_text("def run_engine(x: int) -> int:\n    return x * 2\n", encoding="utf-8")
        (repo / "caller.py").write_text("from engine import run_engine\nval = run_engine(3)\n", encoding="utf-8")

        con = sb_graph_daemon.open_db()
        try:
            idx = sb_graph_daemon.index_repo(repo, con)
            self.assertEqual(idx["filesUpdated"], 2)
        finally:
            con.close()

        hits = sb_graph_daemon.query_symbols("run_engine")
        self.assertEqual(len(hits), 1)
        deps = sb_graph_daemon.query_dependents("engine")
        self.assertTrue(any(d["file"].endswith("caller.py") for d in deps))

        tick = sb_nervous_system.run_tick(cwd=repo, refresh_memory=False)
        self.assertEqual(tick["tickCount"], 1)
        self.assertGreaterEqual(tick["symbols"]["symbols"], 1)
        status = sb_nervous_system.read_status()
        self.assertTrue(status["ok"])
        self.assertEqual(status["state"]["tickCount"], 1)


if __name__ == "__main__":
    unittest.main()
