#!/usr/bin/env python3
"""Unit tests for all shadibrain zero-token Python boosters and the stdio MCP server."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
MCP_STDIN_DEADLINE_S = 10.0
sys.path.insert(0, str(REPO_ROOT / "boosters"))

import sb_blast_radius
import sb_cache_guard
import sb_context_pack
import sb_contract_oracle
import sb_hybrid_memory
import sb_loop_breaker
import sb_mcp_server
import sb_skill_match
import sb_symbol_index


class TestShadibrainBoosters(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_path = Path(self._tmp.name)
        self._prev_home = os.environ.get("SHADIBRAIN_HOME")
        os.environ["SHADIBRAIN_HOME"] = str(self.tmp_path / "sb-home")

    def tearDown(self) -> None:
        if self._prev_home is None:
            os.environ.pop("SHADIBRAIN_HOME", None)
        else:
            os.environ["SHADIBRAIN_HOME"] = self._prev_home
        self._tmp.cleanup()

    def test_symbol_index_and_query(self) -> None:
        repo = self.tmp_path / "demo-repo"
        repo.mkdir()
        (repo / "auth.py").write_text("def verify_session_token(tok: str) -> bool:\n    return bool(tok)\n", encoding="utf-8")
        (repo / "ui.ts").write_text("export function renderHeader(title: string) { return title; }\n", encoding="utf-8")

        con = sb_symbol_index.open_db()
        try:
            res = sb_symbol_index.index_repo(repo, con)
            self.assertEqual(res["filesSeen"], 2)
            self.assertGreaterEqual(res["symbolsTotal"], 2)

            hits = sb_symbol_index.query_symbols("verify_session", con)
            self.assertEqual(len(hits), 1)
            self.assertEqual(hits[0]["name"], "verify_session_token")
        finally:
            con.close()

    def test_blast_radius_reverse_deps_and_test_slicer(self) -> None:
        repo = self.tmp_path / "blast-repo"
        repo.mkdir()
        (repo / "core.py").write_text("def calc(x): return x + 1\n", encoding="utf-8")
        (repo / "service.py").write_text("from core import calc\ndef run(): return calc(1)\n", encoding="utf-8")
        (repo / "test_service.py").write_text("from service import run\nassert run() == 2\n", encoding="utf-8")

        res = sb_blast_radius.compute_blast(repo, ["core.py"])
        self.assertIn("service.py", res["hop1"])
        self.assertIn("test_service.py", res["hop2"])
        self.assertIn("test_service.py", res["impactedTests"])

        # Second call hits incremental cache and returns identical graph
        res_cached = sb_blast_radius.compute_blast(repo, ["core.py"])
        self.assertEqual(res_cached["hop1"], res["hop1"])
        self.assertEqual(res_cached["hop2"], res["hop2"])

        # Editing a file invalidates only that file's cached imports
        (repo / "extra.py").write_text("from core import calc\n", encoding="utf-8")
        res_updated = sb_blast_radius.compute_blast(repo, ["core.py"])
        self.assertIn("extra.py", res_updated["hop1"])

        # Deleting a file prunes stale cache entries
        (repo / "extra.py").unlink()
        res_pruned = sb_blast_radius.compute_blast(repo, ["core.py"])
        self.assertNotIn("extra.py", res_pruned["hop1"])

    def test_context_pack_respects_cap(self) -> None:
        packed = sb_context_pack.pack_context("Edit src/core/lib.js and src/guards/bash-guard.js", REPO_ROOT, max_chars=900)
        self.assertTrue(packed.startswith("<auto-context>"))
        self.assertLessEqual(len(packed), 900)
        self.assertIn("src/core/lib.js", packed)

    def test_contract_oracle_detects_breaking_vs_additive(self) -> None:
        old_c = {"api.py": sb_contract_oracle.extract_python_contracts("def fetch(id: str) -> dict:\n    return {}\n")}
        new_c = {"api.py": sb_contract_oracle.extract_python_contracts("def fetch(id: str, tenant: str) -> list:\n    return []\ndef helper():\n    pass\n")}
        diff = sb_contract_oracle.diff_contracts(old_c, new_c)
        self.assertTrue(any("NEW REQUIRED PARAM" in b for b in diff["breaking"]))
        self.assertTrue(any("RETURN TYPE CHANGED" in b for b in diff["breaking"]))
        self.assertTrue(any("ADDED function" in a for a in diff["additive"]))

    def test_hybrid_memory_bm25_and_vector_rrf(self) -> None:
        notes = self.tmp_path / "notes"
        notes.mkdir()
        (notes / "adr-001.md").write_text("# PostgreSQL Migration\nWe migrated billing ledger from SQLite to PostgreSQL for ACID locking.\n", encoding="utf-8")
        (notes / "adr-002.md").write_text("# Frontend Typography\nWe adopted IBM Plex Sans and IBM Plex Mono for clear technical dashboards.\n", encoding="utf-8")

        con = sb_hybrid_memory.open_db()
        try:
            idx = sb_hybrid_memory.index_dirs([("notes", notes)], con)
            self.assertEqual(idx["indexed"], 2)
            hits = sb_hybrid_memory.query_memory("PostgreSQL billing ACID locking", con)
            self.assertGreaterEqual(len(hits), 1)
            self.assertIn("PostgreSQL", hits[0]["title"])

            # Verify binary vec_blob is populated and re-indexing unchanged files skips all docs
            blob_count = con.execute("SELECT COUNT(*) FROM docs WHERE vec_blob IS NOT NULL").fetchone()[0]
            self.assertEqual(blob_count, 2)
            idx2 = sb_hybrid_memory.index_dirs([("notes", notes)], con)
            self.assertEqual(idx2["indexed"], 0)
            self.assertEqual(idx2["skipped"], 2)

            # Verify legacy rows with vec_blob IS NULL still score via JSON fallback
            con.execute("UPDATE docs SET vec_blob = NULL")
            con.commit()
            legacy_hits = sb_hybrid_memory.query_memory("PostgreSQL billing ACID locking", con)
            self.assertGreaterEqual(len(legacy_hits), 1)
            self.assertIn("PostgreSQL", legacy_hits[0]["title"])
        finally:
            con.close()

    def test_hybrid_memory_keeps_low_cosine_bm25_hit_in_top3(self) -> None:
        notes = self.tmp_path / "long-notes"
        notes.mkdir()
        query = "sqlite fts5 blast radius contract oracle"
        filler = " ".join(f"unrelated{n} gardening{n} pottery{n}" for n in range(20))
        (notes / "target.md").write_text(f"# Big Guide\n{query}\n{filler}\n", encoding="utf-8")
        for n in range(4):
            (notes / f"short-{n}.md").write_text(f"# Short {n}\nsqlite blast radius note {n}\n", encoding="utf-8")

        con = sb_hybrid_memory.open_db()
        try:
            sb_hybrid_memory.index_dirs([("long", notes)], con)
            qvec = sb_hybrid_memory.embed_text(query)
            row = con.execute("SELECT vec FROM docs WHERE path LIKE '%target.md'").fetchone()
            cos = sb_hybrid_memory.cosine(qvec, json.loads(row[0]))
            self.assertTrue(0.0 < cos < 0.05, cos)
            hits = sb_hybrid_memory.query_memory(query, con, limit=3)
            self.assertTrue(any(h["path"].endswith("target.md") for h in hits), [h["path"] for h in hits])
        finally:
            con.close()

    def test_loop_breaker_warn_block_and_reset(self) -> None:
        sid = "unit-session"
        err = "AssertionError: expected 200 at line 42 (0x7ffee123)"
        self.assertEqual(sb_loop_breaker.observe_tool(sid, "Bash", {}, err)["action"], "ok")
        self.assertEqual(sb_loop_breaker.observe_tool(sid, "Bash", {}, err)["action"], "ok")
        self.assertEqual(sb_loop_breaker.observe_tool(sid, "Bash", {}, err)["action"], "warn")
        self.assertEqual(sb_loop_breaker.observe_tool(sid, "Bash", {}, err)["action"], "block")
        # Passing test command resets cleanly
        res = sb_loop_breaker.observe_tool(sid, "Bash", {"command": "npm test"}, "All 42 tests passed")
        self.assertEqual(res["action"], "reset")

    def test_cache_guard_reports_deterministic_hooks(self) -> None:
        audit = sb_cache_guard.audit_prefix_stability()
        self.assertTrue(audit["allStable"])

    def test_skill_matcher_ranks_relevant_capabilities(self) -> None:
        hits = sb_skill_match.match_skills("Check blast radius callers and test slicer", sb_skill_match.BUILTIN_SKILLS)
        self.assertTrue(hits)
        self.assertEqual(hits[0]["name"], "blast-radius")

    def test_mcp_server_jsonrpc_protocol(self) -> None:
        init = sb_mcp_server.handle_request({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
        self.assertEqual(init["result"]["serverInfo"]["name"], "shadibrain-boosters")

        tools = sb_mcp_server.handle_request({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
        names = [t["name"] for t in tools["result"]["tools"]]
        self.assertEqual(names, ["shadibrain_list", "shadibrain_run"])

        call_list = sb_mcp_server.handle_request({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "shadibrain_list", "arguments": {}}})
        self.assertFalse(call_list["result"]["isError"])
        self.assertIn("blast", call_list["result"]["content"][0]["text"])

        call_run = sb_mcp_server.handle_request({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {"name": "shadibrain_run", "arguments": {"cmd": "skills", "args": ["--prompt", "contract drift"]}},
        })
        self.assertFalse(call_run["result"]["isError"])
        self.assertIn("contract-oracle", call_run["result"]["content"][0]["text"])

        # Verify autofix, codemod, precommit, and sandbox subcommands are registered in CLI + MCP
        list_text = call_list["result"]["content"][0]["text"]
        self.assertIn("autofix", list_text)
        self.assertIn("codemod", list_text)
        self.assertIn("precommit", list_text)
        self.assertIn("sandbox", list_text)

        sample = self.tmp_path / "mcp_demo.py"
        sample.write_text("def old_name():\n    return 1\n", encoding="utf-8")

        call_autofix = sb_mcp_server.handle_request({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {"name": "shadibrain_run", "arguments": {"cmd": "autofix", "args": ["detect", str(sample), "--json"]}},
        })
        self.assertFalse(call_autofix["result"]["isError"])
        self.assertIn('"tool": "ruff"', call_autofix["result"]["content"][0]["text"])

        call_codemod = sb_mcp_server.handle_request({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": {
                "name": "shadibrain_run",
                "arguments": {
                    "cmd": "codemod",
                    "args": ["--cwd", str(self.tmp_path), "--op", "rename-symbol", "--from", "old_name", "--to", "new_name", "--dry-run", "--json"],
                },
            },
        })
        self.assertFalse(call_codemod["result"]["isError"])
        self.assertIn('"replacements": 1', call_codemod["result"]["content"][0]["text"])

        diff_file = self.tmp_path / "clean.diff"
        diff_file.write_text("diff --git a/a.py b/a.py\n--- a/a.py\n+++ b/a.py\n@@ -1,0 +1,1 @@\n+x = 1\n", encoding="utf-8")

        call_precommit = sb_mcp_server.handle_request({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": {"name": "shadibrain_run", "arguments": {"cmd": "precommit", "args": ["--cwd", str(self.tmp_path), "--diff-file", str(diff_file), "--json"]}},
        })
        self.assertFalse(call_precommit["result"]["isError"])
        self.assertIn('"ok": true', call_precommit["result"]["content"][0]["text"])

        call_sandbox = sb_mcp_server.handle_request({
            "jsonrpc": "2.0",
            "id": 8,
            "method": "tools/call",
            "params": {"name": "shadibrain_run", "arguments": {"cmd": "sandbox", "args": ["slop", "--diff-file", str(diff_file), "--json"]}},
        })
        self.assertFalse(call_sandbox["result"]["isError"])
        self.assertIn('"verdict": "pass"', call_sandbox["result"]["content"][0]["text"])

        # Day 10: evictor is an MCP tool; hook bridge + universal hooks are CLI-only lifecycle commands
        self.assertIn("evict", list_text)
        self.assertIn("hooks", list_text)
        self.assertIn("hook-bridge", list_text)
        run_desc = tools["result"]["tools"][1]["inputSchema"]["properties"]["cmd"]["description"]
        self.assertIn("evict", run_desc)

        transcript = self.tmp_path / "session.jsonl"
        transcript.write_text(
            json.dumps({"type": "user", "message": {"content": "Port the evictor and never break the CI build"}}) + "\n",
            encoding="utf-8",
        )
        call_evict = sb_mcp_server.handle_request({
            "jsonrpc": "2.0",
            "id": 9,
            "method": "tools/call",
            "params": {"name": "shadibrain_run", "arguments": {"cmd": "evict", "args": ["--transcript", str(transcript), "--json"]}},
        })
        self.assertFalse(call_evict["result"]["isError"])
        evict_report = json.loads(call_evict["result"]["content"][0]["text"])
        self.assertLessEqual(evict_report["estPacketTokens"], evict_report["maxTokens"])
        self.assertIn("never break the CI build", evict_report["packet"])

        # Day 11: bandit router and brief compiler are registered in CLI + MCP
        self.assertIn("bandit", list_text)
        self.assertIn("brief", list_text)
        self.assertIn("bandit", run_desc)
        self.assertIn("brief", run_desc)

        call_bandit = sb_mcp_server.handle_request({
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/call",
            "params": {"name": "shadibrain_run", "arguments": {"cmd": "bandit", "args": ["pick", "--route", "build", "--json"]}},
        })
        self.assertFalse(call_bandit["result"]["isError"])
        bandit_out = json.loads(call_bandit["result"]["content"][0]["text"])
        self.assertEqual(bandit_out["route"], "build")
        self.assertIsNotNone(bandit_out["selected"])

        call_brief = sb_mcp_server.handle_request({
            "jsonrpc": "2.0",
            "id": 11,
            "method": "tools/call",
            "params": {
                "name": "shadibrain_run",
                "arguments": {"cmd": "brief", "args": ["--brief", "Refactor mcp_demo.py safely", "--cwd", str(self.tmp_path), "--json"]},
            },
        })
        self.assertFalse(call_brief["result"]["isError"])
        brief_out = json.loads(call_brief["result"]["content"][0]["text"])
        self.assertTrue(brief_out["validation"]["valid"])
        self.assertLess(brief_out["chars"], 8000)

    def test_mcp_child_does_not_inherit_server_stdin(self) -> None:
        """Regression: a stdin-reading booster must not block on (or eat) the JSON-RPC stream."""
        server = subprocess.Popen(
            [sys.executable, str(REPO_ROOT / "boosters" / "sb_mcp_server.py")],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
        )
        lines: list[str] = []
        reader = threading.Thread(target=lambda: lines.append(server.stdout.readline()), daemon=True)
        try:
            request = {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "shadibrain_run", "arguments": {"cmd": "hooks", "args": ["generic", "pre-tool"]}},
            }
            server.stdin.write(json.dumps(request) + "\n")
            server.stdin.flush()  # stdin stays open, like a real MCP host
            reader.start()
            reader.join(MCP_STDIN_DEADLINE_S)
            self.assertTrue(lines and lines[0], "MCP server hung: the child booster read the server's stdin")
            reply = json.loads(lines[0])
            self.assertFalse(reply["result"]["isError"])
            self.assertEqual(reply["result"]["content"][0]["text"], "{}")
        finally:
            server.kill()
            server.wait(timeout=5)
            server.stdin.close()
            server.stdout.close()

    def test_sb_boost_cli_exposes_day12_subcommands(self) -> None:
        import io
        from contextlib import redirect_stdout

        import sb_boost

        for name in ("bandit", "brief", "evict", "evictor", "graph-daemon", "nervous"):
            self.assertIn(name, sb_boost.DISPATCH)

        repo = self.tmp_path / "cli-repo"
        repo.mkdir()
        (repo / "mod.py").write_text("def cli_graph_symbol():\n    return 7\n", encoding="utf-8")

        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = sb_boost.main(["graph-daemon", "index", str(repo), "--json"])
        self.assertEqual(rc, 0)
        idx = json.loads(buf.getvalue())
        self.assertEqual(idx[0]["filesUpdated"], 1)

        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = sb_boost.main(["nervous", "tick", "--cwd", str(repo), "--no-memory", "--json"])
        self.assertEqual(rc, 0)
        tick = json.loads(buf.getvalue())
        self.assertEqual(tick["tickCount"], 1)
        self.assertGreaterEqual(tick["symbols"]["symbols"], 1)

    def test_mcp_schema_footprint_under_350_tokens_for_all_25_boosters(self) -> None:
        import math

        import sb_boost

        expected_25 = (
            "index", "query", "blast", "pack", "contracts", "memory", "loop", "cache-audit", "skills",
            "autofix", "codemod", "precommit", "sandbox", "evict", "hook-bridge", "hooks",
            "bandit", "brief", "graph-daemon", "nervous",
            "telemetry", "replay", "auto-refine", "inkling-jobs", "inkling-triage",
        )
        self.assertEqual(len(expected_25), 25)

        tools_resp = sb_mcp_server.handle_request({"jsonrpc": "2.0", "id": 25, "method": "tools/list"})
        tools = tools_resp["result"]["tools"]
        self.assertEqual(len(tools), 2)

        cmd_desc = tools[1]["inputSchema"]["properties"]["cmd"]["description"]
        for cmd in expected_25:
            self.assertIn(cmd, sb_boost.DISPATCH, f"{cmd} missing from sb_boost.DISPATCH")
            self.assertIn(cmd, cmd_desc, f"{cmd} missing from MCP cmd schema description")

        compact_chars = len(json.dumps(tools, separators=(",", ":")))
        pretty_chars = len(json.dumps(tools))
        compact_tokens = math.ceil(compact_chars / 4)
        pretty_tokens = math.ceil(pretty_chars / 4)
        self.assertLess(compact_tokens, 350, f"Compact MCP schema exceeded 350 tokens: {compact_tokens}")
        self.assertLess(pretty_tokens, 350, f"Pretty MCP schema exceeded 350 tokens: {pretty_tokens}")

    def test_mcp_inprocess_dispatch_isolates_cwd_and_errors(self) -> None:
        orig_cwd = os.getcwd()
        # Unknown booster returns isError=True cleanly without crashing or spawning
        bad = sb_mcp_server.handle_request({
            "jsonrpc": "2.0",
            "id": 91,
            "method": "tools/call",
            "params": {"name": "shadibrain_run", "arguments": {"cmd": "nonexistent_booster_xyz", "cwd": str(self.tmp_path)}},
        })
        self.assertTrue(bad["result"]["isError"])
        self.assertIn("Unknown booster command", bad["result"]["content"][0]["text"])
        self.assertEqual(os.getcwd(), orig_cwd)

        # Argparse SystemExit(2) on bad flags is caught cleanly and restores cwd
        bad_args = sb_mcp_server.handle_request({
            "jsonrpc": "2.0",
            "id": 92,
            "method": "tools/call",
            "params": {"name": "shadibrain_run", "arguments": {"cmd": "skills", "args": ["--not-a-real-flag"], "cwd": str(self.tmp_path)}},
        })
        self.assertTrue(bad_args["result"]["isError"])
        self.assertEqual(os.getcwd(), orig_cwd)


if __name__ == "__main__":
    unittest.main()
