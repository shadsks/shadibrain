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
import sys
import tempfile
import unittest
from pathlib import Path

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


if __name__ == "__main__":
    unittest.main()
