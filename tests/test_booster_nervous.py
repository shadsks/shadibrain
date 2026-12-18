#!/usr/bin/env python3
"""Unit tests for boosters/sb_nervous_system.py:
tick cadence, atomic state persistence, configurable alert thresholds,
quiet-mode gating, and exponential backoff cooldowns.
"""

from __future__ import annotations

import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "boosters"))

import sb_nervous_system


class TestBoosterNervousSystem(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self._prev_env = {
            k: os.environ.get(k)
            for k in ("SHADIBRAIN_HOME", "SHADIBRAIN_CONFIG", "CLAUDE_CONFIG_DIR")
        }
        self.claude_dir = self.root / "claude"
        self.sb_home = self.root / "sb-home"
        self.claude_dir.mkdir()
        self.sb_home.mkdir()
        os.environ["CLAUDE_CONFIG_DIR"] = str(self.claude_dir)
        os.environ["SHADIBRAIN_HOME"] = str(self.sb_home)
        os.environ["SHADIBRAIN_CONFIG"] = str(self.sb_home / "shadibrain.config.json")

        self.repo = self.root / "repo"
        self.repo.mkdir()
        subprocess.run(["git", "init", "-q"], cwd=str(self.repo), check=True)
        subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=str(self.repo), check=True)
        subprocess.run(["git", "config", "user.name", "Test User"], cwd=str(self.repo), check=True)
        (self.repo / "app.py").write_text("def handle_health():\n    return 'ok'\n", encoding="utf-8")
        subprocess.run(["git", "add", "."], cwd=str(self.repo), check=True)
        subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=str(self.repo), check=True)

    def tearDown(self) -> None:
        for k, v in self._prev_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self._tmp.cleanup()

    def test_tick_persists_state_and_collects_subsystem_metrics(self) -> None:
        (self.claude_dir / "CLAUDE.md").write_text("# Rules\nKeep diffs small.\n", encoding="utf-8")
        (self.repo / "untracked.py").write_text("def extra_fn():\n    return 2\n", encoding="utf-8")
        state_file = self.root / "state.json"

        st1 = sb_nervous_system.run_tick(
            cwd=self.repo,
            state_path=state_file,
            claude_root=self.claude_dir,
            now_ts=1_700_000_000.0,
        )
        self.assertTrue(state_file.is_file())
        self.assertEqual(st1["tickCount"], 1)
        self.assertTrue(st1["repo"]["isGitRepo"])
        self.assertEqual(st1["repo"]["dirtyFiles"], 1)
        self.assertEqual(st1["repo"]["untrackedFiles"], 1)
        self.assertGreater(st1["budget"]["alwaysLoadedChars"], 0)
        self.assertGreaterEqual(st1["symbols"]["symbols"], 2)
        self.assertGreaterEqual(st1["bandit"]["routesTracked"], 1)

        # Persisted JSON matches returned snapshot and increments on next tick.
        disk = json.loads(state_file.read_text(encoding="utf-8"))
        self.assertEqual(disk["tickCount"], 1)
        st2 = sb_nervous_system.run_tick(
            cwd=self.repo,
            state_path=state_file,
            claude_root=self.claude_dir,
            now_ts=1_700_000_060.0,
        )
        self.assertEqual(st2["tickCount"], 2)

    def test_daemon_tick_cadence_respects_memory_and_symbol_intervals(self) -> None:
        sleeps: list[float] = []
        clock = [1_700_000_000.0]

        def fake_sleep(sec: float) -> None:
            sleeps.append(sec)
            clock[0] += sec

        hist = sb_nervous_system.run_daemon(
            cwd=self.repo,
            interval=30.0,
            max_ticks=4,
            memory_every=2,
            symbols_every=1,
            claude_root=self.claude_dir,
            sleep_fn=fake_sleep,
            clock_fn=lambda: clock[0],
        )
        self.assertEqual(len(hist), 4)
        self.assertEqual(sleeps, [30.0, 30.0, 30.0])
        self.assertEqual([h["tickCount"] for h in hist], [1, 2, 3, 4])
        # Ticks 0 and 2 refresh memory (index_dirs returns indexed count); ticks 1 and 3 skip refresh.
        self.assertIn("indexed", hist[0]["memory"]["index"])
        self.assertIs(hist[1]["memory"]["index"].get("skipped"), True)
        self.assertIn("indexed", hist[2]["memory"]["index"])
        self.assertIs(hist[3]["memory"]["index"].get("skipped"), True)
        # Symbols refresh on every tick (symbols_every=1).
        for entry in hist:
            self.assertNotIn("skipped", entry["symbols"]["update"])

    def test_configurable_thresholds_and_bad_values_fallback(self) -> None:
        cfg_file = self.sb_home / "shadibrain.config.json"
        cfg_file.write_text(
            json.dumps({
                "nervous": {
                    "thresholds": {
                        "dirtyFilesWarn": 2,
                        "dirtyFilesCritical": 5,
                        "budgetWarnChars": "not-a-number",
                        "backoffFactor": 0.2,
                    }
                }
            }),
            encoding="utf-8",
        )
        resolved = sb_nervous_system.resolve_thresholds({"staleDocsWarn": 3})
        self.assertEqual(resolved["dirtyFilesWarn"], 2.0)
        self.assertEqual(resolved["dirtyFilesCritical"], 5.0)
        self.assertEqual(resolved["staleDocsWarn"], 3.0)
        # Invalid string and <1.0 backoff factor safely fall back to defaults.
        self.assertEqual(resolved["budgetWarnChars"], sb_nervous_system.DEFAULT_THRESHOLDS["budgetWarnChars"])
        self.assertEqual(resolved["backoffFactor"], sb_nervous_system.DEFAULT_THRESHOLDS["backoffFactor"])

        alerts = sb_nervous_system.evaluate_alerts(
            {
                "repo": {"dirtyFiles": 3},
                "budget": {"alwaysLoadedChars": 25000},
                "memory": {"staleCount": 4},
                "cache": {"allStable": False},
                "tickMs": 2500.0,
            },
            resolved,
        )
        by_code = {a["code"]: a["severity"] for a in alerts}
        self.assertEqual(by_code["repo_dirty"], "warn")
        self.assertEqual(by_code["budget_overflow"], "critical")
        self.assertEqual(by_code["memory_stale"], "warn")
        self.assertEqual(by_code["cache_unstable"], "critical")
        self.assertEqual(by_code["tick_slow"], "warn")

    def test_quiet_mode_and_exponential_backoff_cooldown_and_recovery(self) -> None:
        bp = self.root / "alerts.json"
        limits = sb_nervous_system.resolve_thresholds({
            "quietCooldownSec": 100.0,
            "backoffFactor": 2.0,
            "maxBackoffSec": 350.0,
        })
        warn_alert = [{"code": "repo_dirty", "severity": "warn", "value": 30, "threshold": 25, "message": "dirty"}]
        crit_alert = [{"code": "repo_dirty", "severity": "critical", "value": 120, "threshold": 100, "message": "very dirty"}]

        # t=0: first trigger emits with 100s cooldown.
        r1 = sb_nervous_system.apply_alert_backoff(warn_alert, limits, now_ts=1000.0, backoff_path=bp)
        self.assertEqual(len(r1["emitted"]), 1)
        self.assertEqual(r1["emitted"][0]["emitCount"], 1)
        self.assertEqual(r1["emitted"][0]["nextCooldownSec"], 100.0)

        # t=+50s: suppressed during cooldown.
        r2 = sb_nervous_system.apply_alert_backoff(warn_alert, limits, now_ts=1050.0, backoff_path=bp)
        self.assertEqual(r2["emitted"], [])
        self.assertEqual(r2["suppressed"][0]["suppressedReason"], "backoff_cooldown")
        self.assertEqual(r2["suppressed"][0]["retryAfterSec"], 50.0)

        # t=+100s: cooldown expired, re-emits with doubled cooldown (200s).
        r3 = sb_nervous_system.apply_alert_backoff(warn_alert, limits, now_ts=1100.0, backoff_path=bp)
        self.assertEqual(len(r3["emitted"]), 1)
        self.assertEqual(r3["emitted"][0]["emitCount"], 2)
        self.assertEqual(r3["emitted"][0]["nextCooldownSec"], 200.0)

        # t=+120s: severity escalation (warn -> critical) breaks through cooldown AND quiet mode.
        r4 = sb_nervous_system.apply_alert_backoff(crit_alert, limits, now_ts=1120.0, quiet=True, backoff_path=bp)
        self.assertEqual(len(r4["emitted"]), 1)
        self.assertEqual(r4["emitted"][0]["severity"], "critical")

        # Clearing alerts resolves repo_dirty and resets backoff state.
        r5 = sb_nervous_system.apply_alert_backoff([], limits, now_ts=1130.0, backoff_path=bp)
        self.assertEqual(r5["resolved"], ["repo_dirty"])

        # Quiet mode suppresses non-critical warnings even when fresh.
        r6 = sb_nervous_system.apply_alert_backoff(warn_alert, limits, now_ts=1140.0, quiet=True, backoff_path=bp)
        self.assertEqual(r6["emitted"], [])
        self.assertEqual(r6["suppressed"][0]["suppressedReason"], "quiet_mode")

    def test_cli_tick_status_alerts_and_reset_backoff(self) -> None:
        (self.repo / "dirty1.py").write_text("x = 1\n", encoding="utf-8")
        (self.repo / "dirty2.py").write_text("y = 2\n", encoding="utf-8")

        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = sb_nervous_system.main([
                "tick", "--cwd", str(self.repo),
                "--thresholds", json.dumps({"dirtyFilesWarn": 2}),
                "--json",
            ])
        self.assertEqual(rc, 0)
        tick_out = json.loads(buf.getvalue())
        self.assertEqual(tick_out["alerts"][0]["code"], "repo_dirty")

        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = sb_nervous_system.main(["status", "--json"])
        self.assertEqual(rc, 0)
        self.assertTrue(json.loads(buf.getvalue())["ok"])

        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = sb_nervous_system.main(["alerts", "--json"])
        self.assertEqual(rc, 0)
        self.assertEqual(len(json.loads(buf.getvalue())["alerts"]), 1)

        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = sb_nervous_system.main(["reset-backoff", "--json"])
        self.assertEqual(rc, 0)
        self.assertTrue(json.loads(buf.getvalue())["cleared"])


if __name__ == "__main__":
    unittest.main()
