#!/usr/bin/env python3
"""Unit tests for boosters/sb_telemetry.py: PII/secret stripping, latency
percentile accuracy, JSONL compaction rollups, and CSV/JSON export.
"""

from __future__ import annotations

import csv
import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "boosters"))

import sb_telemetry


class TestBoosterTelemetry(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.store = self.root / "telemetry-events.jsonl"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_pii_and_secret_stripping_across_record_and_export(self) -> None:
        fake_aws = "AKIA" + "IOSFODNN7EXAMPLE"
        fake_gh = "ghp" + "_" + "1234567890abcdef1234567890abcdef"
        fake_pem = "-----BEGIN " + "RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAsecretbody\n-----END " + "RSA PRIVATE KEY-----"
        fake_email = "alice.dev" + "@example.org"
        fake_ip = "192.168." + "42.99"
        fake_win = "C:\\" + "Users\\" + "AliceDev\\repo\\app.py"
        fake_posix = "/Users/" + "alice/src/main.py"

        rec = sb_telemetry.record_event(
            "hook",
            f"pre-edit-{fake_email}",
            latency_ms=2.5,
            tokens_saved=120,
            meta={
                "aws": fake_aws,
                "gh": fake_gh,
                "pem": fake_pem,
                "ip": fake_ip,
                "win": fake_win,
                "posix": fake_posix,
                "listVal": [fake_email, fake_ip],
            },
            path=self.store,
        )

        raw_disk = self.store.read_text(encoding="utf-8")
        csv_out = sb_telemetry.export_events(self.store, fmt="csv")
        json_out = sb_telemetry.export_events(self.store, fmt="json")

        for leaked in (fake_aws, fake_gh, "MIIEowIBAAKCAQEAsecretbody", fake_email, fake_ip, "AliceDev", "/Users/alice"):
            self.assertNotIn(leaked, raw_disk)
            self.assertNotIn(leaked, csv_out)
            self.assertNotIn(leaked, json_out)

        self.assertIn("[REDACTED email]", rec["name"])
        self.assertIn("[REDACTED aws_access_key]", rec["meta"]["aws"])
        self.assertIn("[REDACTED github_token]", rec["meta"]["gh"])
        self.assertIn("[REDACTED private_key]", rec["meta"]["pem"])
        self.assertIn("[REDACTED ip]", rec["meta"]["ip"])
        self.assertIn("<HOME>", rec["meta"]["win"])
        self.assertIn("<HOME>", rec["meta"]["posix"])

    def test_percentile_and_token_aggregation_accuracy(self) -> None:
        for i in range(1, 21):
            sb_telemetry.record_event(
                "booster",
                "query",
                latency_ms=float(i),
                tokens_in=10,
                tokens_out=5,
                tokens_saved=100,
                ok=(i % 4 != 0),  # 5 failures out of 20 -> 25.0% error rate
                ts=1700000000.0 + i,
                path=self.store,
            )
        sb_telemetry.record_event(
            "hook",
            "pre-edit",
            latency_ms=50.0,
            tokens_in=0,
            tokens_out=0,
            tokens_saved=500,
            ok=True,
            ts=1700000100.0,
            path=self.store,
        )

        rows = sb_telemetry.load_events(self.store)
        agg = sb_telemetry.aggregate_events(rows)

        q = agg["byGroup"]["booster:query"]
        self.assertEqual(q["count"], 20)
        self.assertEqual(q["okCount"], 15)
        self.assertEqual(q["errorCount"], 5)
        self.assertEqual(q["errorRatePct"], 25.0)
        self.assertEqual(q["tokensIn"], 200)
        self.assertEqual(q["tokensOut"], 100)
        self.assertEqual(q["tokensSaved"], 2000)
        self.assertEqual(q["latencyMs"]["min"], 1.0)
        self.assertEqual(q["latencyMs"]["mean"], 10.5)
        self.assertEqual(q["latencyMs"]["p50"], 10.0)
        self.assertEqual(q["latencyMs"]["p95"], 19.0)
        self.assertEqual(q["latencyMs"]["p99"], 20.0)
        self.assertEqual(q["latencyMs"]["max"], 20.0)

        ov = agg["overall"]
        self.assertEqual(ov["count"], 21)
        self.assertEqual(ov["tokensSaved"], 2500)
        self.assertEqual(ov["latencyMs"]["max"], 50.0)

    def test_jsonl_compaction_preserves_totals_and_bounds_records(self) -> None:
        for i in range(40):
            sb_telemetry.record_event(
                "booster",
                "blast",
                latency_ms=10.0 + (i % 5),
                tokens_in=5,
                tokens_out=2,
                tokens_saved=50,
                ok=(i % 10 != 0),  # 4 failures
                ts=1700000000.0 + i,
                path=self.store,
            )
        # Inject corrupt JSONL lines to verify resilience
        with self.store.open("a", encoding="utf-8") as fh:
            fh.write("{corrupt json\nnot-an-object\n")

        res1 = sb_telemetry.compact_events(self.store, max_events=10)
        self.assertTrue(res1["compacted"])
        self.assertEqual(res1["beforeRecords"], 40)
        self.assertEqual(res1["afterRecords"], 11)  # 1 rollup + 10 kept
        self.assertEqual(res1["rollupCount"], 30)

        rows = sb_telemetry.load_events(self.store)
        agg = sb_telemetry.aggregate_events(rows)
        self.assertEqual(agg["overall"]["count"], 40)
        self.assertEqual(agg["overall"]["errorCount"], 4)
        self.assertEqual(agg["overall"]["tokensIn"], 200)
        self.assertEqual(agg["overall"]["tokensOut"], 80)
        self.assertEqual(agg["overall"]["tokensSaved"], 2000)
        # Rollup must not pollute latency min with 0.0
        self.assertEqual(agg["overall"]["latencyMs"]["count"], 10)
        self.assertGreaterEqual(agg["overall"]["latencyMs"]["min"], 10.0)

        # Second compaction folds prior rollup + newly evicted rows cleanly
        for i in range(5):
            sb_telemetry.record_event("booster", "blast", latency_ms=12.0, tokens_saved=50, ts=1700001000.0 + i, path=self.store)
        res2 = sb_telemetry.compact_events(self.store, max_events=8)
        self.assertEqual(res2["afterRecords"], 9)
        self.assertEqual(res2["rollupCount"], 37)
        agg2 = sb_telemetry.aggregate_events(sb_telemetry.load_events(self.store))
        self.assertEqual(agg2["overall"]["count"], 45)
        self.assertEqual(agg2["overall"]["tokensSaved"], 2250)

    def test_age_based_compaction_evicts_stale_records(self) -> None:
        now = 1700500000.0
        old_ts = now - (10 * 86400.0)
        recent_ts = now - (1 * 86400.0)
        for i in range(3):
            sb_telemetry.record_event("booster", "pack", latency_ms=5.0, tokens_saved=300, ts=old_ts + i, path=self.store)
        for i in range(2):
            sb_telemetry.record_event("booster", "pack", latency_ms=6.0, tokens_saved=400, ts=recent_ts + i, path=self.store)

        res = sb_telemetry.compact_events(self.store, max_events=50, max_age_days=7.0, now_ts=now)
        self.assertEqual(res["rollupCount"], 3)
        self.assertEqual(res["afterRecords"], 3)  # 1 rollup + 2 recent
        agg = sb_telemetry.aggregate_events(sb_telemetry.load_events(self.store))
        self.assertEqual(agg["overall"]["tokensSaved"], 1700)

    def test_csv_and_json_export_neutralizes_spreadsheet_formulas(self) -> None:
        sb_telemetry.record_event(
            "booster",
            "=CMD|'/C calc'!A0",
            latency_ms=1.5,
            tokens_saved=80,
            meta={"note": "+SUM(A1:A2)"},
            path=self.store,
        )
        csv_path = self.root / "out.csv"
        csv_text = sb_telemetry.export_events(self.store, fmt="csv", output_path=csv_path)
        self.assertTrue(csv_path.is_file())
        parsed = list(csv.DictReader(io.StringIO(csv_text)))
        self.assertEqual(len(parsed), 1)
        self.assertTrue(parsed[0]["name"].startswith("'="))

        agg_csv = sb_telemetry.export_events(self.store, fmt="csv", aggregate=True)
        agg_rows = list(csv.DictReader(io.StringIO(agg_csv)))
        self.assertEqual(len(agg_rows), 1)
        self.assertEqual(agg_rows[0]["tokensSaved"], "80")

        agg_json = json.loads(sb_telemetry.export_events(self.store, fmt="json", aggregate=True))
        self.assertEqual(agg_json["overall"]["tokensSaved"], 80)

    def test_cli_subcommands_and_snapshot_alerts(self) -> None:
        snap_out = self.root / "snap.json"
        for failed in (False, True, True):
            argv = [
                "record",
                "--store", str(self.store),
                "--kind", "booster",
                "--name", "query",
                "--latency-ms", "2.0",
                "--tokens-saved", "100",
                "--json",
            ]
            if failed:
                argv.append("--failed")
            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = sb_telemetry.main(argv)
            self.assertEqual(rc, 0)

        buf_sum = io.StringIO()
        with redirect_stdout(buf_sum):
            rc = sb_telemetry.main(["summary", "--store", str(self.store), "--json"])
        self.assertEqual(rc, 0)
        self.assertEqual(json.loads(buf_sum.getvalue())["overall"]["count"], 3)

        buf_snap = io.StringIO()
        with redirect_stdout(buf_snap):
            rc = sb_telemetry.main(["snapshot", "--store", str(self.store), "--out", str(snap_out), "--json"])
        self.assertEqual(rc, 0)
        snap = json.loads(buf_snap.getvalue())
        self.assertTrue(snap_out.is_file())
        self.assertTrue(any(a["key"] == "high_error_rate" for a in snap["alerts"]))


if __name__ == "__main__":
    unittest.main()
