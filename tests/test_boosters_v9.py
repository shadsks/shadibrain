#!/usr/bin/env python3
"""Integration regression suite for ShadiBrain v9 telemetry, replay, auto-refine & Inkling (#21-#25).

Verifies cross-booster workflows across telemetry, replay-bench, auto-refine,
inkling-jobs, inkling-triage, and full 25-booster CLI/MCP dispatch.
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

import sb_auto_refine
import sb_boost
import sb_inkling_jobs
import sb_inkling_triage
import sb_mcp_server
import sb_replay_bench
import sb_telemetry


class TestBoostersV9Integration(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="sb-v9-")
        self.tmp_path = Path(self._tmp.name)
        self._prev_home = os.environ.get("SHADIBRAIN_HOME")
        os.environ["SHADIBRAIN_HOME"] = str(self.tmp_path / "sb-home")

    def tearDown(self) -> None:
        if self._prev_home is None:
            os.environ.pop("SHADIBRAIN_HOME", None)
        else:
            os.environ["SHADIBRAIN_HOME"] = self._prev_home
        self._tmp.cleanup()

    def test_v9_telemetry_pii_stripping_compaction_and_export(self) -> None:
        ev_file = self.tmp_path / "events.jsonl"
        fake_tok = "ghp_" + "abcdef1234567890abcdef1234567890abcd"
        for i in range(5):
            sb_telemetry.record_event(
                "booster",
                "blast",
                latency_ms=10.0 + i * 2.5,
                tokens_saved=400 + i * 20,
                ok=True,
                meta={"note": f"user@example.com from 10.0.0.{i + 1} key={fake_tok}"},
                path=ev_file,
            )
        rows = sb_telemetry.load_events(ev_file)
        self.assertEqual(len(rows), 5)
        raw_dump = ev_file.read_text(encoding="utf-8")
        self.assertNotIn("user@example.com", raw_dump)
        self.assertNotIn("10.0.0.1", raw_dump)
        self.assertNotIn(fake_tok, raw_dump)

        agg = sb_telemetry.aggregate_events(rows)
        self.assertEqual(agg["records"], 5)
        self.assertGreater(agg["overall"]["tokensSaved"], 0)

        csv_out = sb_telemetry.export_events(ev_file, fmt="csv")
        self.assertIn("name", csv_out.splitlines()[0])

        compacted = sb_telemetry.compact_events(ev_file, max_events=3)
        self.assertTrue(compacted["compacted"])
        self.assertEqual(compacted["evictedRecords"], 2)
        self.assertEqual(compacted["rollupCount"], 2)

    def test_v9_replay_bench_determinism_and_compare(self) -> None:
        run1 = sb_replay_bench.run_replay_bench()
        run2 = sb_replay_bench.run_replay_bench()
        self.assertEqual(run1["inputDigest"], run2["inputDigest"])
        self.assertEqual(run1["promptsReplayed"], run2["promptsReplayed"])
        self.assertGreater(run1["routerSavingsPct"], 0)

        cmp_res = sb_replay_bench.compare_replays(run1, run2)
        self.assertFalse(cmp_res.get("regressed", False))

    def test_v9_auto_refine_mines_workflows_and_emits_valid_proposals(self) -> None:
        log = self.tmp_path / "actions.jsonl"
        seq = [("Read", ".py"), ("Bash", "git status"), ("Edit", ".py"), ("Bash", "python -m unittest")]
        events = []
        for sess in ("s1", "s2", "s3"):
            for _ in range(2):
                for tool, head in seq:
                    events.append(json.dumps({"ts": 1, "session": sess, "tool": tool, "head": head}))
        log.write_text("\n".join(events) + "\n", encoding="utf-8")

        res = sb_auto_refine.mine_and_distill(
            log_path=log,
            state_dir=self.tmp_path,
            out_root=self.tmp_path / "out",
            min_repeats=3,
            min_sessions=2,
            write_drafts=True,
        )
        self.assertGreaterEqual(len(res["workflows"]), 1)
        self.assertGreaterEqual(len(res["writtenProposals"]), 1)
        prop = json.loads(Path(res["writtenProposals"][0]).read_text(encoding="utf-8"))
        self.assertEqual(set(prop.keys()), {"summary", "evidence", "edits"})

    def test_v9_inkling_triage_enqueues_and_drains_jobs(self) -> None:
        jdb = self.tmp_path / "queue.sqlite"
        qdb = self.tmp_path / "qcache.sqlite"

        # 1. Triage classifies P0 security issue higher priority than P3 docs chore
        p0 = sb_inkling_triage.classify_task("Fix SQL injection and secret leak in login", labels=["security"])
        p3 = sb_inkling_triage.classify_task("Fix README typo", labels=["docs"])
        self.assertEqual(p0["priority"], "P0")
        self.assertEqual(p3["priority"], "P3")
        self.assertLess(p0["queuePriority"], p3["queuePriority"])

        # 2. Enqueue both into Inkling jobs and verify P0 drains first
        sb_inkling_jobs.enqueue_job("triage-p3", payload={"title": "docs"}, priority=p3["queuePriority"], db_path=jdb)
        sb_inkling_jobs.enqueue_job("triage-p0", payload={"title": "sec"}, priority=p0["queuePriority"], db_path=jdb)
        order: list[str] = []

        def _handler(payload: dict) -> dict:
            order.append(str(payload.get("title") or ""))
            return {"handled": payload.get("title")}

        drained = sb_inkling_jobs.drain_queue(
            handlers={"triage-p0": _handler, "triage-p3": _handler},
            db_path=jdb,
            max_jobs=5,
            force=True,
        )
        self.assertEqual(drained["drained"], 2)
        self.assertEqual(order, ["sec", "docs"])

        # 3. Fuzz matrix + Q&A cache round-trip
        sample = self.tmp_path / "sample.py"
        sample.write_text("def parse_limit(raw: str, limit: int) -> list:\n    return []\n", encoding="utf-8")
        fuzz = sb_inkling_triage.generate_fuzz_matrix(sample, use_inkling=False)
        self.assertEqual(fuzz["functions"], 1)

        sb_inkling_triage.qcache_put(self.tmp_path, "How does mcp_server cap output?", "MAX_OUT_CHARS=6000", db_path=qdb)
        hit = sb_inkling_triage.qcache_get(self.tmp_path, "How does mcp_server cap output", db_path=qdb)
        self.assertTrue(hit["hit"])
        self.assertIn("6000", hit["answer"])

    def test_v9_all_25_boosters_registered_in_cli_and_mcp(self) -> None:
        expected_25 = (
            "index", "query", "blast", "pack", "contracts", "memory", "loop", "cache-audit", "skills",
            "autofix", "codemod", "precommit", "sandbox", "evict", "hook-bridge", "hooks",
            "bandit", "brief", "graph-daemon", "nervous",
            "telemetry", "replay", "auto-refine", "inkling-jobs", "inkling-triage",
        )
        self.assertEqual(len(expected_25), 25)
        for cmd in expected_25:
            self.assertIn(cmd, sb_boost.DISPATCH, f"Missing CLI dispatch for {cmd}")

        # Smoke-test MCP execution for Day 13-14 commands
        for cmd, args in (
            ("telemetry", ["summary", "--json"]),
            ("replay", ["--json"]),
            ("inkling-triage", ["classify", "--title", "Fix SQL injection in auth", "--json"]),
            ("inkling-jobs", ["status", "--json"]),
        ):
            resp = sb_mcp_server.handle_request({
                "jsonrpc": "2.0",
                "id": 99,
                "method": "tools/call",
                "params": {"name": "shadibrain_run", "arguments": {"cmd": cmd, "args": args}},
            })
            self.assertFalse(resp["result"]["isError"], f"MCP {cmd} failed: {resp}")


if __name__ == "__main__":
    unittest.main()
