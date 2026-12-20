#!/usr/bin/env python3
"""Unit tests for boosters/sb_inkling_jobs.py and boosters/sb_inkling_triage.py:
priority job queue, RAM-load guard, clip discovery, P0-P3 issue classifier,
pre-review diff triage, fuzz matrix generation, and semantic Q&A cache.
"""

from __future__ import annotations

import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "boosters"))

import sb_inkling_jobs
import sb_inkling_triage


class TestBoosterInkling(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.qdb = self.root / "queue.sqlite"
        self.cdb = self.root / "qcache.sqlite"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_queue_enqueue_priority_order_cancel_and_drain(self) -> None:
        j_low = sb_inkling_jobs.enqueue_job("custom", {"tag": "low"}, priority=80, db_path=self.qdb)
        j_mid = sb_inkling_jobs.enqueue_job("custom", {"tag": "mid"}, priority=50, db_path=self.qdb)
        j_high = sb_inkling_jobs.enqueue_job("custom", {"tag": "high"}, priority=10, db_path=self.qdb)
        sb_inkling_jobs.enqueue_job("unknown-kind", {}, priority=90, db_path=self.qdb)

        cancel_res = sb_inkling_jobs.cancel_job(j_mid["id"], db_path=self.qdb)
        self.assertTrue(cancel_res["cancelled"])

        order: list[str] = []

        def handle_custom(payload: dict[str, object]) -> str:
            order.append(str(payload["tag"]))
            return f"ran:{payload['tag']}"

        res = sb_inkling_jobs.drain_queue(
            max_jobs=5,
            force=True,
            db_path=self.qdb,
            handlers={"custom": handle_custom},
        )
        self.assertEqual(res["drained"], 3)
        self.assertEqual(order, ["high", "low"])
        self.assertEqual(res["jobs"][0]["id"], j_high["id"])
        self.assertEqual(res["jobs"][1]["id"], j_low["id"])
        self.assertEqual(res["jobs"][2]["status"], "skipped")

        counts = sb_inkling_jobs.queue_counts(self.qdb)
        self.assertEqual(counts["done"], 2)
        self.assertEqual(counts["cancelled"], 1)
        self.assertEqual(counts["skipped"], 1)
        self.assertEqual(counts["pending"], 0)

    def test_queue_drain_respects_memory_guard_and_force_override(self) -> None:
        sb_inkling_jobs.enqueue_job("echo", {"x": 1}, priority=20, db_path=self.qdb)

        blocked = sb_inkling_jobs.drain_queue(
            max_jobs=2,
            force=False,
            max_ram_pct=75.0,
            db_path=self.qdb,
            ram_reader=lambda: 88.5,
        )
        self.assertEqual(blocked["drained"], 0)
        self.assertIn("memory load", blocked["skippedReason"])

        forced = sb_inkling_jobs.drain_queue(
            max_jobs=2,
            force=True,
            max_ram_pct=75.0,
            db_path=self.qdb,
            ram_reader=lambda: 88.5,
        )
        self.assertEqual(forced["drained"], 1)
        self.assertEqual(forced["jobs"][0]["status"], "done")

    def test_compile_clips_dry_run_skips_already_linked_notes(self) -> None:
        vault = self.root / "vault"
        (vault / "Clippings").mkdir(parents=True)
        (vault / "Notes").mkdir(parents=True)
        (vault / "Clippings" / "already-linked.md").write_text("# A\n", encoding="utf-8")
        (vault / "Clippings" / "fresh-clip.md").write_text("# B\n", encoding="utf-8")
        (vault / "Notes" / "index.md").write_text("See [[Clippings/already-linked]]\n", encoding="utf-8")

        uncompiled = sb_inkling_jobs.find_uncompiled_clips(vault)
        self.assertEqual([p.name for p in uncompiled], ["fresh-clip.md"])

        dry = sb_inkling_jobs.compile_clips(vault, limit=5, dry_run=True)
        self.assertEqual(len(dry), 1)
        self.assertEqual(dry[0]["clip"], "fresh-clip.md")
        self.assertEqual(dry[0]["status"], "dry-run")

    def test_triage_classify_and_batch_priority_ranking(self) -> None:
        items = [
            {"id": 1, "title": "Fix typo in README documentation", "labels": ["docs"]},
            {"id": 2, "title": "Add Cursor adapter support for hooks", "labels": ["enhancement"]},
            {"id": 3, "title": "CI failing with regression in parser test", "labels": ["bug"]},
            {"id": 4, "title": "Fix secret leak and auth bypass vulnerability", "labels": ["security"]},
        ]
        ranked = sb_inkling_triage.triage_batch(items)
        self.assertEqual([r["priority"] for r in ranked], ["P0", "P1", "P2", "P3"])
        self.assertEqual([r["id"] for r in ranked], [4, 3, 2, 1])
        self.assertEqual(ranked[0]["recommendedRoute"], "audit")
        self.assertEqual(ranked[0]["queuePriority"], 10)
        self.assertEqual(ranked[3]["recommendedRoute"], "small-edit")
        self.assertEqual(ranked[3]["queuePriority"], 80)

    def test_triage_pre_review_fuzz_matrix_qcache_and_cli_enqueue(self) -> None:
        bad_line = "except ValueError: " + "pass"
        diff = (
            "diff --git a/worker.py b/worker.py\n"
            "--- a/worker.py\n"
            "+++ b/worker.py\n"
            "@@ -1,0 +1,1 @@\n"
            f"+{bad_line}\n"
        )
        pr = sb_inkling_triage.pre_review_diff(self.root, use_inkling=False, diff_text=diff)
        self.assertEqual(pr["engine"], "deterministic")
        self.assertEqual(pr["slopVerdict"], "fail")
        self.assertTrue(any("swallowed_error" in item for item in pr["checklist"]))

        py_mod = self.root / "sample.py"
        py_mod.write_text("def compute(name: str, count: int) -> bool:\n    return bool(name and count)\n", encoding="utf-8")
        fz_py = sb_inkling_triage.generate_fuzz_matrix(py_mod, use_inkling=False)
        self.assertTrue(fz_py["ok"])
        self.assertEqual(fz_py["functions"], 1)
        self.assertIn("name", fz_py["matrix"][0]["edgeVectors"])

        js_mod = self.root / "sample.js"
        js_mod.write_text("export function parseInput(raw, limit = 10) { return raw; }\n", encoding="utf-8")
        fz_js = sb_inkling_triage.generate_fuzz_matrix(js_mod, use_inkling=False)
        self.assertTrue(fz_js["ok"])
        self.assertEqual(fz_js["matrix"][0]["function"], "parseInput")

        # QCache put + fuzzy Jaccard hit
        sb_inkling_triage.qcache_put(self.root, "how does bash firewall unwrap sudo wrappers", "It parses tokens iteratively.", db_path=self.cdb)
        hit = sb_inkling_triage.qcache_get(self.root, "how does bash firewall unwrap sudo wrappers?", db_path=self.cdb)
        self.assertTrue(hit["hit"])
        self.assertEqual(hit["hits"], 1)
        self.assertIn("parses tokens", hit["answer"])

        # CLI classify --enqueue wires directly into sb_inkling_jobs SQLite queue
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = sb_inkling_triage.main([
                "classify",
                "--title", "Fix critical production outage on startup",
                "--enqueue",
                "--db", str(self.qdb),
                "--json",
            ])
        self.assertEqual(rc, 0)
        parsed = json.loads(buf.getvalue())
        self.assertEqual(parsed["priority"], "P0")
        self.assertGreater(parsed["jobId"], 0)
        stored = sb_inkling_jobs.get_job(parsed["jobId"], db_path=self.qdb)
        self.assertIsNotNone(stored)
        self.assertEqual(stored["priority"], 10)


if __name__ == "__main__":
    unittest.main()
