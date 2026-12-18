#!/usr/bin/env python3
"""Unit and integration tests for boosters/sb_graph_daemon.py:
incremental AST indexing, multi-language symbol & edge extraction,
stale-PID recovery, live-lock contention, and localhost socket health/shutdown.
"""

from __future__ import annotations

import io
import json
import os
import sys
import tempfile
import threading
import unittest
from contextlib import redirect_stdout
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "boosters"))

import sb_graph_daemon


class TestBoosterGraphDaemon(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self._prev_home = os.environ.get("SHADIBRAIN_HOME")
        os.environ["SHADIBRAIN_HOME"] = str(self.root / "sb-home")
        self.repo = self.root / "demo-app"
        self.repo.mkdir()
        self.db_file = self.root / "symbols.sqlite"
        self.pid_file = self.root / "graph-daemon.pid"

    def tearDown(self) -> None:
        if self._prev_home is None:
            os.environ.pop("SHADIBRAIN_HOME", None)
        else:
            os.environ["SHADIBRAIN_HOME"] = self._prev_home
        self._tmp.cleanup()

    def test_incremental_index_update_and_delete_pruning(self) -> None:
        auth = self.repo / "auth.py"
        auth.write_text(
            "import hashlib\n\ndef verify_alpha_token(tok: str) -> bool:\n    return bool(tok)\n",
            encoding="utf-8",
        )
        util = self.repo / "util.ts"
        util.write_text(
            "import { x } from './auth';\nexport function formatLedgerRow(v: string) { return v; }\n",
            encoding="utf-8",
        )

        conn = sb_graph_daemon.open_db(self.db_file)
        try:
            r1 = sb_graph_daemon.index_repo(self.repo, conn)
            self.assertEqual(r1["filesSeen"], 2)
            self.assertEqual(r1["filesUpdated"], 2)
            self.assertEqual(r1["filesRemoved"], 0)
            self.assertGreaterEqual(r1["symbolsTotal"], 2)

            # Second run with no file changes performs zero re-parses.
            r2 = sb_graph_daemon.index_repo(self.repo, conn)
            self.assertEqual(r2["filesUpdated"], 0)
            self.assertEqual(r2["filesRemoved"], 0)

            # Modify auth.py (bump mtime + size) and verify old symbol is replaced.
            auth.write_text(
                "import hmac\n\ndef verify_beta_signature(tok: str, key: str) -> bool:\n    return bool(tok and key)\n",
                encoding="utf-8",
            )
            st = auth.stat()
            os.utime(auth, (st.st_atime + 2, st.st_mtime + 2))
            r3 = sb_graph_daemon.index_repo(self.repo, conn)
            self.assertEqual(r3["filesUpdated"], 1)
            self.assertEqual(r3["filesRemoved"], 0)

            # Delete util.ts and verify stale rows are pruned.
            util.unlink()
            r4 = sb_graph_daemon.index_repo(self.repo, conn)
            self.assertEqual(r4["filesUpdated"], 0)
            self.assertEqual(r4["filesRemoved"], 1)
        finally:
            conn.close()

        self.assertEqual(sb_graph_daemon.query_symbols("verify_alpha", path=self.db_file), [])
        beta_hits = sb_graph_daemon.query_symbols("verify_beta", path=self.db_file)
        self.assertEqual(len(beta_hits), 1)
        self.assertEqual(beta_hits[0]["name"], "verify_beta_signature")
        self.assertEqual(sb_graph_daemon.query_symbols("formatLedgerRow", path=self.db_file), [])

        deps = sb_graph_daemon.query_dependents("hmac", repo="demo-app", path=self.db_file)
        self.assertEqual(len(deps), 1)
        self.assertEqual(deps[0]["file"], "auth.py")

    def test_multilang_extraction_python_js_go_rust(self) -> None:
        (self.repo / "svc.py").write_text("class BillingEngine:\n    async def charge_card(self): pass\n", encoding="utf-8")
        (self.repo / "worker.go").write_text('package main\nimport "fmt"\nfunc DispatchJob() { fmt.Println() }\n', encoding="utf-8")
        (self.repo / "engine.rs").write_text("use std::io;\npub struct TokenBucket {}\npub async fn refill_bucket() {}\n", encoding="utf-8")

        conn = sb_graph_daemon.open_db(self.db_file)
        try:
            res = sb_graph_daemon.index_repo(self.repo, conn)
            self.assertEqual(res["filesSeen"], 3)
            self.assertGreaterEqual(res["symbolsTotal"], 5)
        finally:
            conn.close()

        for sym in ("BillingEngine", "charge_card", "DispatchJob", "TokenBucket", "refill_bucket"):
            hits = sb_graph_daemon.query_symbols(sym, path=self.db_file)
            self.assertTrue(any(h["name"] == sym for h in hits), f"missing {sym}")

        stats = sb_graph_daemon.index_stats(self.db_file)
        self.assertTrue(stats["dbExists"])
        self.assertEqual(stats["files"], 3)
        self.assertGreaterEqual(stats["edges"], 2)

    def test_stale_pid_recovery_and_live_lock_contention(self) -> None:
        # 1. Stale PID file pointing to dead process is recovered cleanly.
        self.pid_file.write_text(json.dumps({"pid": 999999, "port": 0}) + "\n", encoding="utf-8")
        stale_status = sb_graph_daemon.health_check(
            self.pid_file, alive_fn=lambda pid: pid == os.getpid()
        )
        self.assertFalse(stale_status["running"])
        self.assertTrue(stale_status["stalePid"])

        lock_info = sb_graph_daemon.acquire_pidfile(
            self.pid_file,
            db_file=self.db_file,
            repos=[self.repo],
            alive_fn=lambda pid: pid == os.getpid(),
        )
        self.assertEqual(lock_info["recoveredStalePid"], 999999)
        self.assertEqual(sb_graph_daemon.read_pidfile(self.pid_file)["pid"], os.getpid())

        # 2. Active lock blocks a second daemon without overwriting pidfile.
        with self.assertRaises(sb_graph_daemon.DaemonAlreadyRunningError) as ctx:
            sb_graph_daemon.acquire_pidfile(
                self.pid_file,
                db_file=self.db_file,
                alive_fn=lambda _pid: True,
            )
        self.assertEqual(ctx.exception.pid, os.getpid())

        # 3. release_pidfile refuses to remove a lock owned by a different PID.
        self.assertFalse(sb_graph_daemon.release_pidfile(self.pid_file, owner_pid=os.getpid() + 1))
        self.assertTrue(self.pid_file.exists())
        self.assertTrue(sb_graph_daemon.release_pidfile(self.pid_file))
        self.assertFalse(self.pid_file.exists())

        # 4. Corrupt pidfile is also recovered cleanly.
        self.pid_file.write_text("{corrupt json", encoding="utf-8")
        lock2 = sb_graph_daemon.acquire_pidfile(self.pid_file, db_file=self.db_file)
        self.assertEqual(lock2["recoveredStalePid"], -1)
        self.assertTrue(sb_graph_daemon.release_pidfile(self.pid_file))

    def test_daemon_socket_health_live_incremental_reindex_and_graceful_shutdown(self) -> None:
        mod = self.repo / "live.py"
        mod.write_text("def initial_symbol():\n    return 1\n", encoding="utf-8")

        ready = threading.Event()
        cycle_one = threading.Event()
        cycle_two = threading.Event()
        holder: dict[str, object] = {}

        def _on_ready(meta: dict[str, object]) -> None:
            holder["meta"] = meta
            ready.set()

        def _on_cycle(cycle_num: int, _res: list[dict[str, object]]) -> None:
            if cycle_num >= 1:
                cycle_one.set()
            if cycle_num >= 2:
                cycle_two.set()

        def _worker() -> None:
            holder["result"] = sb_graph_daemon.run_daemon(
                [self.repo],
                interval=5.0,
                db_file=self.db_file,
                pid_path=self.pid_file,
                port=0,
                on_ready=_on_ready,
                on_cycle=_on_cycle,
            )

        t = threading.Thread(target=_worker, daemon=True)
        t.start()
        try:
            self.assertTrue(ready.wait(timeout=5.0), "daemon failed to start")
            self.assertTrue(cycle_one.wait(timeout=5.0), "initial index cycle did not finish")
            hc = sb_graph_daemon.health_check(self.pid_file, timeout=2.0)
            self.assertTrue(hc["ok"], hc)
            self.assertTrue(hc["running"])
            self.assertGreater(hc["port"], 0)
            self.assertEqual(hc["health"]["pid"], os.getpid())

            # Wait briefly for cycle 1, then query via control socket.
            port = int(hc["port"])
            q1 = sb_graph_daemon.send_control_request(port, {"op": "query", "term": "initial_symbol"})
            self.assertTrue(q1["ok"])
            self.assertEqual(len(q1["hits"]), 1)

            # Edit file on disk and trigger immediate reindex over socket.
            mod.write_text("def updated_live_symbol():\n    return 2\n", encoding="utf-8")
            st = mod.stat()
            os.utime(mod, (st.st_atime + 2, st.st_mtime + 2))
            reidx = sb_graph_daemon.send_control_request(port, {"op": "reindex"})
            self.assertTrue(reidx["ok"])
            self.assertTrue(cycle_two.wait(timeout=5.0), "reindex cycle did not complete")

            q2 = sb_graph_daemon.send_control_request(port, {"op": "query", "term": "updated_live"})
            self.assertTrue(q2["ok"])
            self.assertEqual(q2["hits"][0]["name"], "updated_live_symbol")

            # Graceful shutdown removes pidfile and exits thread cleanly.
            stop_res = sb_graph_daemon.stop_daemon(self.pid_file, timeout=3.0)
            self.assertTrue(stop_res["ok"], stop_res)
            self.assertTrue(stop_res["stopped"])
            self.assertEqual(stop_res["via"], "socket")
        finally:
            t.join(timeout=5.0)
            self.assertFalse(t.is_alive(), "daemon thread did not exit")
            self.assertFalse(self.pid_file.exists(), "pidfile not cleaned up")

    def test_cli_index_query_status_and_stale_stop(self) -> None:
        (self.repo / "cli.py").write_text("def cli_probe_fn():\n    return True\n", encoding="utf-8")
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = sb_graph_daemon.main(["index", str(self.repo), "--db", str(self.db_file), "--json"])
        self.assertEqual(rc, 0)
        idx_out = json.loads(buf.getvalue())
        self.assertEqual(idx_out[0]["filesUpdated"], 1)

        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = sb_graph_daemon.main(["query", "cli_probe", "--db", str(self.db_file), "--json"])
        self.assertEqual(rc, 0)
        hits = json.loads(buf.getvalue())
        self.assertEqual(hits[0]["name"], "cli_probe_fn")

        # Stale pidfile cleanup via CLI `stop --json`
        self.pid_file.write_text(json.dumps({"pid": 999998, "port": 0}) + "\n", encoding="utf-8")
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = sb_graph_daemon.main(["stop", "--pidfile", str(self.pid_file), "--json"])
        self.assertEqual(rc, 0)
        self.assertFalse(self.pid_file.exists())


if __name__ == "__main__":
    unittest.main()
