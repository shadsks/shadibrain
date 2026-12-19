#!/usr/bin/env python3
"""Tests for boosters/sb_replay_bench.py and boosters/sb_auto_refine.py:
byte-level replay determinism, skill-listing cap audits, regression diffs,
workflow n-gram pruning, loop-breaker/failure extraction, secret masking,
and end-to-end compatibility with src/core/refine.js.
"""

from __future__ import annotations

import ast
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "boosters"))

import sb_auto_refine
import sb_replay_bench


class TestBoosterReplayAndAutoRefine(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _make_skills_dir(self) -> Path:
        sdir = self.root / "skills"
        (sdir / "alpha-audit").mkdir(parents=True)
        (sdir / "alpha-audit" / "SKILL.md").write_text(
            "---\n"
            "name: alpha-audit\n"
            "description: audit sql injection and webhook auth diffs\n"
            "when_to_use: security review on webhook handlers\n"
            "---\n# Alpha Audit\n",
            encoding="utf-8",
        )
        (sdir / "oversized-skill").mkdir(parents=True)
        (sdir / "oversized-skill" / "SKILL.md").write_text(
            "---\n"
            "name: oversized-skill\n"
            f"description: {'verbose ' * 250}\n"
            "---\n# Oversized\n",
            encoding="utf-8",
        )
        return sdir

    def test_replay_bench_is_byte_deterministic_across_repeated_runs(self) -> None:
        sdir = self._make_skills_dir()
        router = self.root / "SKILL-ROUTER.md"
        router.write_text("# Router\n" + ("x" * 4000), encoding="utf-8")

        trace = self.root / "prompts.jsonl"
        trace.write_text(
            "\n".join([
                json.dumps({"prompt": "audit webhook auth diffs for sql injection"}),
                json.dumps({
                    "type": "user",
                    "message": {
                        "role": "user",
                        "content": [{"type": "text", "text": "check blast radius caller impact and test slicer"}],
                    },
                }),
                json.dumps({"prompt": "<task-notification> background tick ignored"}),
                json.dumps({"text": "search obsidian vault adr decisions with bm25"}),
            ]) + "\n",
            encoding="utf-8",
        )

        r1 = sb_replay_bench.run_replay_bench(
            prompts_file=trace,
            router_path=router,
            skills_root=sdir,
        )
        r2 = sb_replay_bench.run_replay_bench(
            prompts_file=trace,
            router_path=router,
            skills_root=sdir,
        )

        self.assertEqual(json.dumps(r1, sort_keys=True), json.dumps(r2, sort_keys=True))
        self.assertEqual(r1["promptsReplayed"], 3)
        self.assertEqual(r1["promptMatchCoveragePct"], 100.0)
        self.assertGreater(r1["routerSavingsPct"], 70.0)
        self.assertEqual(r1["skillListings"]["skillCount"], 2)
        self.assertEqual(r1["skillListings"]["overCapCount"], 1)
        self.assertEqual(r1["skillListings"]["heaviest"][0]["skill"], "oversized-skill")

    def test_compare_replays_detects_coverage_regression_and_cli_exit_code(self) -> None:
        sdir = self._make_skills_dir()
        router = self.root / "SKILL-ROUTER.md"
        router.write_text("x" * 3000, encoding="utf-8")

        good_prompts = self.root / "good.txt"
        good_prompts.write_text(
            "audit bash firewall destructive rm command\n"
            "check api schema contract breaking drift\n",
            encoding="utf-8",
        )
        base_file = self.root / "baseline.json"
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc_base = sb_replay_bench.main([
                "--prompts", str(good_prompts),
                "--skills-dir", str(sdir),
                "--router", str(router),
                "--out", str(base_file),
                "--json",
            ])
        self.assertEqual(rc_base, 0)
        self.assertTrue(base_file.is_file())

        # Re-running with identical prompts passes comparison (exit 0)
        buf_ok = io.StringIO()
        with redirect_stdout(buf_ok):
            rc_ok = sb_replay_bench.main([
                "--prompts", str(good_prompts),
                "--skills-dir", str(sdir),
                "--router", str(router),
                "--compare", str(base_file),
                "--json",
            ])
        self.assertEqual(rc_ok, 0)
        self.assertFalse(json.loads(buf_ok.getvalue())["comparison"]["regressed"])

        # Re-running with unmatched prompts regresses coverage (exit 1)
        bad_prompts = self.root / "bad.txt"
        bad_prompts.write_text("zzz_unmatched_token_alpha\nzzz_unmatched_token_beta\n", encoding="utf-8")
        buf_reg = io.StringIO()
        with redirect_stdout(buf_reg):
            rc_reg = sb_replay_bench.main([
                "--prompts", str(bad_prompts),
                "--skills-dir", str(sdir),
                "--router", str(router),
                "--compare", str(base_file),
                "--json",
            ])
        self.assertEqual(rc_reg, 1)
        cmp_data = json.loads(buf_reg.getvalue())["comparison"]
        self.assertTrue(cmp_data["regressed"])
        self.assertLess(cmp_data["coverageDeltaPct"], 0.0)

    def test_mine_workflows_prunes_subsumed_ngrams_and_skips_trivial_repeats(self) -> None:
        rows: list[dict[str, object]] = []
        pattern = [
            ("Read", ".py"),
            ("Bash", "pytest"),
            ("Edit", ".py"),
            ("Bash", "git"),
        ]
        for sess in ("s1", "s2"):
            for _ in range(2):
                for tool, head in pattern:
                    rows.append({"session": sess, "tool": tool, "head": head})
            # Trivial identical repeats must be ignored
            for _ in range(5):
                rows.append({"session": sess, "tool": "Read", "head": ".md"})

        wfs = sb_auto_refine.mine_workflows(rows, min_repeats=3, min_sessions=2)
        self.assertEqual(len(wfs), 1)
        self.assertEqual(wfs[0]["steps"], ["Read:.py", "Bash:pytest", "Edit:.py", "Bash:git"])
        self.assertEqual(wfs[0]["count"], 4)
        self.assertEqual(wfs[0]["sessions"], 2)

    def test_load_loop_breaker_trips_reads_error_streaks_and_file_thrash(self) -> None:
        lb_dir = self.root / "runtime" / "loop-breaker"
        lb_dir.mkdir(parents=True)
        (lb_dir / "sess1-main.json").write_text(
            json.dumps({
                "errorStreaks": {"abc123def456": 4, "single_hit": 1},
                "fileEdits": {"src/auth.py": 6, "src/ok.py": 2},
            }),
            encoding="utf-8",
        )

        trips = sb_auto_refine.load_loop_breaker_trips(self.root / "runtime")
        kinds = {t["kind"] for t in trips}
        self.assertEqual(kinds, {"error-streak", "file-thrash"})
        self.assertEqual(len(trips), 2)

    def test_auto_refine_proposals_mask_secrets_compile_macros_and_pass_refine_js(self) -> None:
        log_file = self.root / "actions.jsonl"
        fake_gh = "ghp" + "_" + "1234567890abcdef1234567890abcdef"
        fake_email = "ops.admin" + "@example.org"

        events: list[dict[str, object]] = []
        seq = [("Read", ".py"), ("Edit", ".py"), ("Bash", "pytest")]
        for sess in ("s1", "s2"):
            for _ in range(2):
                for tool, head in seq:
                    events.append({"session": sess, "tool": tool, "head": head})
            events.append({
                "session": sess,
                "tool": "Bash",
                "head": "deploy",
                "ok": False,
                "error": f"AuthError for {fake_email} using {fake_gh}",
            })
        log_file.write_text("\n".join(json.dumps(e) for e in events) + "\n", encoding="utf-8")

        lb_dir = self.root / "runtime" / "loop-breaker"
        lb_dir.mkdir(parents=True)
        (lb_dir / "s1-main.json").write_text(
            json.dumps({"errorStreaks": {"timeout-in-worker": 3}}),
            encoding="utf-8",
        )

        out_dir = self.root / "out"
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = sb_auto_refine.main([
                "--log", str(log_file),
                "--state-dir", str(self.root / "runtime"),
                "--out-dir", str(out_dir),
                "--write-drafts",
                "--json",
            ])
        self.assertEqual(rc, 0)
        res = json.loads(buf.getvalue())
        self.assertGreaterEqual(len(res["writtenProposals"]), 2)
        self.assertEqual(len(res["writtenMacros"]), 1)

        # Every macro draft compiles cleanly
        for mf in res["writtenMacros"]:
            code = Path(mf).read_text(encoding="utf-8")
            ast.parse(code, filename=mf)

        # Zero secret or email leakage across every written proposal
        for pf in res["writtenProposals"]:
            raw = Path(pf).read_text(encoding="utf-8")
            self.assertNotIn(fake_gh, raw)
            self.assertNotIn(fake_email, raw)

        # Verify real src/core/refine.js accepts every generated proposal (--dry-run)
        node_bin = shutil.which("node")
        if node_bin:
            refine_js = REPO_ROOT / "src" / "core" / "refine.js"
            refine_root = self.root / "refine-store"
            env = {**os.environ, "SHADIBRAIN_REFINE_ROOT": str(refine_root)}
            for pf in res["writtenProposals"]:
                r = subprocess.run(
                    [node_bin, str(refine_js), "apply", pf, "--session", "day13-test", "--dry-run"],
                    cwd=str(REPO_ROOT),
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=10.0,
                    check=False,
                )
                self.assertEqual(r.returncode, 0, f"refine.js rejected {pf}: {r.stdout} {r.stderr}")


if __name__ == "__main__":
    unittest.main()
