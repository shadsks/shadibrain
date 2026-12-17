#!/usr/bin/env python3
"""Tests for boosters/sb_bandit_router.py: cold-start priors, UCB1/Thompson
exploration-exploitation convergence, recency decay, state persistence,
and corrupt-state recovery (deterministic across OS with fixed seeds).
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import random
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "boosters"))

import sb_bandit_router as bandit


class TestBoosterBandit(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_path = Path(self._tmp.name)
        self._prev_home = os.environ.get("SHADIBRAIN_HOME")
        self._prev_matrix = os.environ.get("SHADIBRAIN_ROUTE_MATRIX")
        os.environ["SHADIBRAIN_HOME"] = str(self.tmp_path / "sb-home")
        os.environ.pop("SHADIBRAIN_ROUTE_MATRIX", None)

    def tearDown(self) -> None:
        if self._prev_home is None:
            os.environ.pop("SHADIBRAIN_HOME", None)
        else:
            os.environ["SHADIBRAIN_HOME"] = self._prev_home
        if self._prev_matrix is None:
            os.environ.pop("SHADIBRAIN_ROUTE_MATRIX", None)
        else:
            os.environ["SHADIBRAIN_ROUTE_MATRIX"] = self._prev_matrix
        self._tmp.cleanup()

    def test_cold_start_respects_route_matrix_priors_across_all_routes(self) -> None:
        matrix = bandit.load_route_matrix()
        self.assertEqual(
            set(matrix["routes"].keys()),
            {"plan", "audit", "build", "tests", "search", "small-edit"},
        )
        for route_name, rcfg in matrix["routes"].items():
            res = bandit.pick_route(route=route_name, strategy="ucb1", explore=True)
            self.assertTrue(res["coldStart"], route_name)
            self.assertFalse(res["reorderedFromStatic"], route_name)
            expected = bandit.arm_key(rcfg["chain"][0])
            self.assertEqual(res["selected"]["armKey"], expected, route_name)
            self.assertEqual(res["selected"]["ucbBonus"], 0.0, route_name)

        classified, signals = bandit.classify_route("audit security diff for cve vulnerability")
        self.assertEqual(classified, "audit")
        self.assertGreater(signals["audit"], 0)

    def test_ucb1_exploration_bonus_and_convergence_to_better_arm(self) -> None:
        state_file = self.tmp_path / "ucb1-state.json"
        # After arm 1 fails once, untried arm 2 receives a larger UCB1 exploration bonus
        bandit.record_outcome("build", "claude-code", "sonnet", "high", passed=False, state_path=state_file)
        after_one = bandit.pick_route(route="build", strategy="ucb1", explore=True, state_path=state_file)
        by_key = {a["armKey"]: a for a in after_one["rankedChain"]}
        self.assertGreater(
            by_key["claude-code:opus:medium"]["ucbBonus"],
            by_key["claude-code:sonnet:high"]["ucbBonus"],
        )

        # Simulated deterministic bandit loop: arm 1 (sonnet) has 15% pass rate, arm 2 (opus) has 95%
        sim_rng = random.Random(20261217)
        true_rates = {
            "claude-code:sonnet:high": 0.15,
            "claude-code:opus:medium": 0.95,
        }
        picks: list[str] = []
        for _ in range(30):
            decision = bandit.pick_route(route="build", strategy="ucb1", explore=True, state_path=state_file)
            sel = decision["selected"]
            picks.append(sel["armKey"])
            e = sel["entry"]
            passed = sim_rng.random() < true_rates[sel["armKey"]]
            bandit.record_outcome(
                "build",
                e["provider"],
                e["model"],
                e["effort"],
                passed=passed,
                state_path=state_file,
            )

        tail_opus = sum(1 for p in picks[-15:] if p == "claude-code:opus:medium")
        self.assertGreaterEqual(tail_opus, 12, f"UCB1 failed to converge: tail picks={picks[-15:]}")
        final = bandit.pick_route(route="build", strategy="ucb1", explore=False, state_path=state_file)
        self.assertEqual(final["selected"]["armKey"], "claude-code:opus:medium")
        self.assertTrue(final["reorderedFromStatic"])

    def test_thompson_sampling_deterministic_seed_and_convergence(self) -> None:
        state_file = self.tmp_path / "thompson-state.json"
        first = bandit.pick_route(route="tests", strategy="thompson", seed=42, state_path=state_file)
        second = bandit.pick_route(route="tests", strategy="thompson", seed=42, state_path=state_file)
        self.assertEqual(first["selected"]["sampledPass"], second["selected"]["sampledPass"])
        self.assertEqual(first["selected"]["armKey"], second["selected"]["armKey"])

        # True pass rates: sonnet=0.20, haiku=0.92 (deterministic simulation with fixed seed)
        sim_rng = random.Random(99)
        true_rates = {
            "claude-code:sonnet:high": 0.20,
            "claude-code:haiku:medium": 0.92,
        }
        picks: list[str] = []
        for step in range(40):
            decision = bandit.pick_route(
                route="tests",
                strategy="thompson",
                explore=True,
                seed=1000 + step,
                state_path=state_file,
            )
            sel = decision["selected"]
            picks.append(sel["armKey"])
            e = sel["entry"]
            passed = sim_rng.random() < true_rates[sel["armKey"]]
            bandit.record_outcome(
                "tests",
                e["provider"],
                e["model"],
                e["effort"],
                passed=passed,
                state_path=state_file,
            )

        self.assertIn("claude-code:sonnet:high", picks)
        self.assertIn("claude-code:haiku:medium", picks)
        tail_haiku = sum(1 for p in picks[-20:] if p == "claude-code:haiku:medium")
        self.assertGreaterEqual(tail_haiku, 16, f"Thompson failed to converge: tail={picks[-20:]}")

    def test_quality_per_cost_prefers_cheaper_arm_when_both_pass(self) -> None:
        state_file = self.tmp_path / "cost-state.json"
        for _ in range(12):
            bandit.record_outcome("plan", "claude-code", "opus", "high", passed=True, state_path=state_file)
            bandit.record_outcome("plan", "claude-code", "sonnet", "high", passed=True, state_path=state_file)
        res = bandit.pick_route(route="plan", strategy="ucb1", explore=False, state_path=state_file)
        self.assertEqual(res["selected"]["armKey"], "claude-code:sonnet:high")
        self.assertTrue(res["reorderedFromStatic"])

    def test_exponential_decay_recovers_arm_after_old_failures(self) -> None:
        state_file = self.tmp_path / "decay-state.json"
        now = 1_800_000_000.0
        old_ts = now - 90.0 * 86400.0
        for _ in range(10):
            bandit.record_outcome("build", "claude-code", "sonnet", "high", passed=False, ts=old_ts, state_path=state_file)
        for _ in range(6):
            bandit.record_outcome("build", "claude-code", "sonnet", "high", passed=True, ts=now - 60.0, state_path=state_file)

        res = bandit.pick_route(route="build", strategy="ucb1", explore=False, state_path=state_file, now=now)
        by_key = {a["armKey"]: a for a in res["rankedChain"]}
        self.assertGreater(by_key["claude-code:sonnet:high"]["posteriorPass"], 0.85)
        self.assertEqual(res["selected"]["armKey"], "claude-code:sonnet:high")

    def test_state_persists_in_user_runtime_dir_and_corrupt_state_resets_safely(self) -> None:
        rec = bandit.record_outcome("search", "claude-code", "haiku", "low", passed=True, tokens=120)
        state_path = Path(rec["statePath"]).resolve()
        self.assertTrue(state_path.is_file())
        self.assertNotIn(str(REPO_ROOT.resolve()), str(state_path))
        self.assertEqual(state_path, bandit.default_state_path().resolve())

        # Corrupt JSON triggers stderr warning and clean reset without crashing
        state_path.write_text("{corrupt json", encoding="utf-8")
        err_buf = io.StringIO()
        with contextlib.redirect_stderr(err_buf):
            res = bandit.pick_route(route="search", strategy="ucb1")
        self.assertIn("corrupt state", err_buf.getvalue().lower())
        self.assertTrue(res["coldStart"])
        reloaded = json.loads(state_path.read_text(encoding="utf-8"))
        self.assertEqual(reloaded["routes"], {})

        # Invalid schema (non-dict routes) also resets cleanly
        state_path.write_text(json.dumps({"routes": ["not-a-dict"]}), encoding="utf-8")
        err_buf2 = io.StringIO()
        with contextlib.redirect_stderr(err_buf2):
            loaded = bandit.load_state(state_path)
        self.assertIn("invalid state schema", err_buf2.getvalue().lower())
        self.assertEqual(loaded["routes"], {})

    def test_corrupt_route_matrix_falls_back_and_exhausted_headroom_drops_arm(self) -> None:
        bad_matrix = self.tmp_path / "bad-matrix.json"
        bad_matrix.write_text("{not-json", encoding="utf-8")
        err_buf = io.StringIO()
        with contextlib.redirect_stderr(err_buf):
            res = bandit.pick_route(route="build", matrix_path=bad_matrix)
        self.assertIn("invalid route matrix", err_buf.getvalue().lower())
        self.assertIsNotNone(res["selected"])

        # Exhausted primary provider drops to 0.0 so secondary provider wins
        custom_matrix = self.tmp_path / "two-provider.json"
        custom_matrix.write_text(
            json.dumps(
                {
                    "version": 1,
                    "routes": {
                        "build": {
                            "chain": [
                                {"provider": "provider-a", "model": "sonnet", "effort": "high"},
                                {"provider": "provider-b", "model": "sonnet", "effort": "high"},
                            ]
                        }
                    },
                }
            ),
            encoding="utf-8",
        )
        health_file = self.tmp_path / "health.json"
        health_file.write_text(
            json.dumps(
                {
                    "accounts": {
                        "provider-a": {"status": "EXHAUSTED"},
                        "provider-b": {"status": "OK", "fiveHourPct": 10},
                    }
                }
            ),
            encoding="utf-8",
        )
        picked = bandit.pick_route(route="build", matrix_path=custom_matrix, health_path=health_file)
        self.assertEqual(picked["selected"]["entry"]["provider"], "provider-b")
        by_prov = {a["entry"]["provider"]: a for a in picked["rankedChain"]}
        self.assertEqual(by_prov["provider-a"]["score"], 0.0)
        self.assertGreater(by_prov["provider-b"]["score"], 0.0)

    def test_cli_pick_record_leaderboard_reset_roundtrip(self) -> None:
        state_file = self.tmp_path / "cli-state.json"
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rc = bandit.main([
                "record",
                "--route", "build",
                "--provider", "claude-code",
                "--model", "sonnet",
                "--effort", "high",
                "--verdict", "pass",
                "--state", str(state_file),
                "--json",
            ])
        self.assertEqual(rc, 0)
        self.assertTrue(json.loads(out.getvalue())["recorded"])

        out_pick = io.StringIO()
        with contextlib.redirect_stdout(out_pick):
            rc = bandit.main([
                "pick",
                "--task", "implement feature refactor",
                "--strategy", "thompson",
                "--seed", "7",
                "--state", str(state_file),
                "--json",
            ])
        self.assertEqual(rc, 0)
        picked = json.loads(out_pick.getvalue())
        self.assertEqual(picked["route"], "build")
        self.assertEqual(picked["strategy"], "thompson")

        out_lb = io.StringIO()
        with contextlib.redirect_stdout(out_lb):
            rc = bandit.main(["leaderboard", "--route", "build", "--state", str(state_file), "--json"])
        self.assertEqual(rc, 0)
        lb = json.loads(out_lb.getvalue())
        self.assertIn("build", lb)

        out_rst = io.StringIO()
        with contextlib.redirect_stdout(out_rst):
            rc = bandit.main(["reset", "--state", str(state_file), "--json"])
        self.assertEqual(rc, 0)
        self.assertTrue(json.loads(out_rst.getvalue())["reset"])

    def test_string_false_passed_values_do_not_raise_posterior(self) -> None:
        state_file = self.tmp_path / "string-passed.json"
        baseline = bandit.pick_route(route="build", strategy="ucb1", explore=False, state_path=state_file)
        base_by_key = {a["armKey"]: a["posteriorPass"] for a in baseline["rankedChain"]}

        # Inject string "false" and other non-bool/0/1 passed values
        state_file.write_text(
            json.dumps(
                {
                    "version": 1,
                    "updatedAt": 1.0,
                    "routes": {
                        "build": [
                            {"ts": 1_800_000_000.0, "armKey": "claude-code:opus:medium", "passed": "false"},
                            {"ts": 1_800_000_001.0, "armKey": "claude-code:opus:medium", "passed": "0"},
                            {"ts": 1_800_000_002.0, "armKey": "claude-code:opus:medium", "passed": "true"},
                            {"ts": 1_800_000_003.0, "armKey": "claude-code:opus:medium", "passed": 2},
                        ]
                    },
                }
            ),
            encoding="utf-8",
        )
        loaded = bandit.load_state(state_file)
        self.assertEqual(loaded["routes"]["build"], [])

        after = bandit.pick_route(
            route="build", strategy="ucb1", explore=False, state_path=state_file, now=1_800_000_010.0
        )
        after_by_key = {a["armKey"]: a["posteriorPass"] for a in after["rankedChain"]}
        self.assertEqual(after_by_key["claude-code:opus:medium"], base_by_key["claude-code:opus:medium"])

    def test_list_typed_cost_weights_does_not_crash_pick(self) -> None:
        custom_matrix = self.tmp_path / "list-cost-matrix.json"
        custom_matrix.write_text(
            json.dumps(
                {
                    "version": 1,
                    "banditPriors": {"costWeights": ["not", "a", "dict"]},
                    "routes": {
                        "build": {
                            "chain": [
                                {"provider": "claude-code", "model": "sonnet", "effort": "high"},
                                {"provider": "claude-code", "model": "opus", "effort": "medium"},
                            ]
                        }
                    },
                }
            ),
            encoding="utf-8",
        )
        res = bandit.pick_route(route="build", matrix_path=custom_matrix)
        self.assertIsNotNone(res["selected"])
        self.assertEqual(res["selected"]["armKey"], "claude-code:sonnet:high")

    def test_corrupt_state_is_backed_up_and_lock_released_after_exception(self) -> None:
        state_file = self.tmp_path / "corrupt-backup.json"
        corrupt_payload = "{corrupt json payload"
        state_file.write_text(corrupt_payload, encoding="utf-8")

        err_buf = io.StringIO()
        with contextlib.redirect_stderr(err_buf):
            loaded = bandit.load_state(state_file)
        self.assertEqual(loaded["routes"], {})
        self.assertIn("corrupt", err_buf.getvalue().lower())
        backups = list(self.tmp_path.glob("corrupt-backup.json.corrupt-*"))
        self.assertEqual(len(backups), 1, f"expected 1 backup, found {backups}")
        self.assertEqual(backups[0].read_text(encoding="utf-8"), corrupt_payload)

        # Lock is released even when an exception occurs during state write
        lock_file = state_file.with_name(f"{state_file.name}.lock")
        orig_replace = os.replace

        def fail_replace(src: str | os.PathLike[str], dst: str | os.PathLike[str]) -> None:
            raise OSError("simulated disk failure")

        os.replace = fail_replace  # type: ignore[assignment]
        try:
            with self.assertRaises(OSError):
                bandit.record_outcome("build", "claude-code", "sonnet", "high", passed=True, state_path=state_file)
        finally:
            os.replace = orig_replace  # type: ignore[assignment]

        self.assertFalse(lock_file.exists(), "lock file was not released after exception")
        # Stale lock file is cleared automatically
        lock_file.write_text("999999\n", encoding="utf-8")
        stale_ts = 1_000_000_000.0
        os.utime(lock_file, (stale_ts, stale_ts))
        # Subsequent write succeeds cleanly and removes stale lock
        rec = bandit.record_outcome("build", "claude-code", "sonnet", "high", passed=True, state_path=state_file)
        self.assertTrue(rec["recorded"])
        self.assertFalse(lock_file.exists())

    def test_leaderboard_rejects_unknown_route(self) -> None:
        state_file = self.tmp_path / "lb-unknown.json"
        with self.assertRaises(ValueError):
            bandit.leaderboard(route="does-not-exist", state_path=state_file)

        out_buf = io.StringIO()
        err_buf = io.StringIO()
        with contextlib.redirect_stdout(out_buf), contextlib.redirect_stderr(err_buf):
            rc = bandit.main(["leaderboard", "--route", "does-not-exist", "--state", str(state_file)])
        self.assertNotEqual(rc, 0)
        self.assertIn("unknown route", err_buf.getvalue().lower())
        self.assertEqual(out_buf.getvalue(), "")

    def test_record_outcome_rejects_non_bool_passed_values(self) -> None:
        state_file = self.tmp_path / "strict-passed.json"
        for bad in ("false", "true", "0", "1", 2, -1, None, 1.0):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                bandit.record_outcome(
                    "build",
                    "claude-code",
                    "sonnet",
                    "high",
                    passed=bad,  # type: ignore[arg-type]
                    state_path=state_file,
                )
        self.assertFalse(state_file.exists())

        # Valid bool and 0/1 values succeed and store exact 0/1
        r0 = bandit.record_outcome("build", "claude-code", "sonnet", "high", passed=0, state_path=state_file)
        r1 = bandit.record_outcome("build", "claude-code", "sonnet", "high", passed=1, state_path=state_file)
        self.assertFalse(r0["passed"])
        self.assertTrue(r1["passed"])
        saved = json.loads(state_file.read_text(encoding="utf-8"))
        self.assertEqual([ev["passed"] for ev in saved["routes"]["build"]], [0, 1])

    def test_corrupt_state_not_overwritten_when_backup_fails(self) -> None:
        state_file = self.tmp_path / "unbacked-corrupt.json"
        corrupt_payload = "{not valid json"
        state_file.write_text(corrupt_payload, encoding="utf-8")

        err_msg = "simulated backup permission denied"

        def fail_replace(src: str | os.PathLike[str], dst: str | os.PathLike[str]) -> None:
            raise OSError(err_msg)

        with mock.patch.object(os, "replace", side_effect=fail_replace):
            err_buf = io.StringIO()
            with contextlib.redirect_stderr(err_buf):
                loaded = bandit.load_state(state_file)
            self.assertEqual(loaded["routes"], {})
            read_err = err_buf.getvalue()
            self.assertIn(str(state_file), read_err)
            self.assertIn("backup failed", read_err.lower())
            self.assertIn(err_msg, read_err)
            self.assertIn("in-memory fresh state", read_err.lower())
            self.assertEqual(state_file.read_text(encoding="utf-8"), corrupt_payload)

            # Invalid schema also preserves the file when backup fails
            bad_schema = json.dumps({"routes": ["not-a-dict"]})
            state_file.write_text(bad_schema, encoding="utf-8")
            err_buf2 = io.StringIO()
            with contextlib.redirect_stderr(err_buf2):
                loaded2 = bandit.load_state(state_file)
            self.assertEqual(loaded2["routes"], {})
            self.assertIn(str(state_file), err_buf2.getvalue())
            self.assertIn(err_msg, err_buf2.getvalue())
            self.assertEqual(state_file.read_text(encoding="utf-8"), bad_schema)

            # Write path refuses to overwrite unbacked corrupt state and reports the error reason
            err_buf3 = io.StringIO()
            with contextlib.redirect_stderr(err_buf3), self.assertRaises(OSError) as ctx:
                bandit.record_outcome(
                    "build", "claude-code", "sonnet", "high", passed=True, state_path=state_file
                )
            write_err = err_buf3.getvalue()
            self.assertIn("backup failed", write_err.lower())
            self.assertIn(err_msg, write_err)
            self.assertIn("refusing", write_err.lower())
            self.assertNotIn("in-memory fresh state", write_err.lower())
            self.assertIn(err_msg, str(ctx.exception))
            self.assertEqual(state_file.read_text(encoding="utf-8"), bad_schema)

    def test_stale_lock_not_removed_while_holder_pid_is_alive(self) -> None:
        state_file = self.tmp_path / "live-lock.json"
        lock_file = state_file.with_name(f"{state_file.name}.lock")
        lock_file.write_text(f"{os.getpid()}\n", encoding="utf-8")
        stale_ts = time.time() - 10.0
        os.utime(lock_file, (stale_ts, stale_ts))

        with self.assertRaises(TimeoutError), bandit._state_lock(state_file, timeout_s=0.06, stale_age_s=5.0):
            pass
        self.assertTrue(lock_file.exists(), "lock held by live PID was removed")

        # Unreadable PID with stale age is still recovered
        lock_file.write_text("not-a-pid\n", encoding="utf-8")
        os.utime(lock_file, (stale_ts, stale_ts))
        with bandit._state_lock(state_file, timeout_s=0.5, stale_age_s=5.0):
            self.assertEqual(lock_file.read_text(encoding="utf-8").strip(), str(os.getpid()))
        self.assertFalse(lock_file.exists())

    def test_far_stale_own_pid_lock_is_recovered_without_sleeping(self) -> None:
        state_file = self.tmp_path / "far-stale-own-pid.json"
        lock_file = state_file.with_name(f"{state_file.name}.lock")
        lock_file.write_text(f"{os.getpid()}\n", encoding="utf-8")
        fixed_old_ts = 1_000_000_000.0
        os.utime(lock_file, (fixed_old_ts, fixed_old_ts))

        self.assertGreater(bandit.LOCK_FORCE_STALE_MULTIPLIER, 1.0)
        with bandit._state_lock(state_file, timeout_s=0.5, stale_age_s=bandit.LOCK_STALE_AGE_S):
            self.assertEqual(lock_file.read_text(encoding="utf-8").strip(), str(os.getpid()))
        self.assertFalse(lock_file.exists())

        if os.name == "nt":
            with mock.patch.object(os, "kill", side_effect=AssertionError("os.kill must never be called on Windows")):
                self.assertFalse(bandit._pid_is_alive(999999))

    @unittest.skipUnless(os.name == "posix", "POSIX os.kill liveness check")
    def test_posix_dead_subprocess_pid_lock_is_recovered(self) -> None:
        proc = subprocess.Popen([sys.executable, "-c", "pass"])
        proc.wait(timeout=5.0)
        dead_pid = proc.pid

        self.assertFalse(bandit._pid_is_alive(dead_pid))
        state_file = self.tmp_path / "posix-dead-pid.json"
        lock_file = state_file.with_name(f"{state_file.name}.lock")
        lock_file.write_text(f"{dead_pid}\n", encoding="utf-8")
        stale_ts = time.time() - 10.0
        os.utime(lock_file, (stale_ts, stale_ts))

        with bandit._state_lock(state_file, timeout_s=0.5, stale_age_s=5.0):
            self.assertEqual(lock_file.read_text(encoding="utf-8").strip(), str(os.getpid()))
        self.assertFalse(lock_file.exists())


if __name__ == "__main__":
    unittest.main()
