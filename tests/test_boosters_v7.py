#!/usr/bin/env python3
"""Integration regression suite for ShadiBrain v7 core boosters (#1-#12).

Verifies cross-booster workflows across symbol-index, blast-radius, context-pack,
contract-oracle, hybrid-memory, loop-breaker, cache-guard, skill-match, autofix,
ast-codemod, git-precommit, and shadow-sandbox on isolated temp repositories.
"""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "boosters"))

import sb_ast_codemod
import sb_autofix
import sb_blast_radius
import sb_cache_guard
import sb_context_pack
import sb_contract_oracle
import sb_git_precommit
import sb_hybrid_memory
import sb_loop_breaker
import sb_shadow_sandbox
import sb_skill_match
import sb_symbol_index


def _git(cwd: Path, *args: str) -> None:
    r = subprocess.run(["git", *args], cwd=str(cwd), capture_output=True, text=True, check=False)
    if r.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed: {r.stderr}")


class TestBoostersV7Integration(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="sb-v7-")
        self.tmp_path = Path(self._tmp.name)
        self._prev_home = os.environ.get("SHADIBRAIN_HOME")
        os.environ["SHADIBRAIN_HOME"] = str(self.tmp_path / "sb-home")

    def tearDown(self) -> None:
        if self._prev_home is None:
            os.environ.pop("SHADIBRAIN_HOME", None)
        else:
            os.environ["SHADIBRAIN_HOME"] = self._prev_home
        self._tmp.cleanup()

    def test_v7_index_blast_pack_and_contract_pipeline(self) -> None:
        repo = self.tmp_path / "app-repo"
        repo.mkdir()
        _git(repo, "init")
        _git(repo, "config", "user.email", "ci@example.com")
        _git(repo, "config", "user.name", "CI")

        (repo / "core.py").write_text(
            "def compute_score(x: int) -> int:\n    return x + 1\n",
            encoding="utf-8",
        )
        (repo / "service.py").write_text(
            "from core import compute_score\ndef run_service(v: int) -> int:\n    return compute_score(v)\n",
            encoding="utf-8",
        )
        (repo / "test_service.py").write_text(
            "import unittest\nfrom service import run_service\n"
            "class T(unittest.TestCase):\n"
            "    def test_ok(self):\n        self.assertEqual(run_service(2), 3)\n",
            encoding="utf-8",
        )
        _git(repo, "add", ".")
        _git(repo, "commit", "-m", "init")

        # 1. Symbol index + query
        con = sb_symbol_index.open_db()
        try:
            idx = sb_symbol_index.index_repo(repo, con)
            self.assertGreaterEqual(idx["symbolsTotal"], 3)
            hits = sb_symbol_index.query_symbols("compute_score", con)
            self.assertEqual(len(hits), 1)
        finally:
            con.close()

        # 2. Blast radius finds direct + transitive test impact
        blast = sb_blast_radius.compute_blast(repo, ["core.py"])
        self.assertIn("service.py", blast["hop1"])
        self.assertIn("test_service.py", blast["impactedTests"])

        # 3. Context pack fits strict cap and mentions target file
        packet = sb_context_pack.pack_context("Refactor core.py and service.py", repo, max_chars=1200)
        self.assertTrue(packet.startswith("<auto-context>"))
        self.assertLessEqual(len(packet), 1200)
        self.assertIn("core.py", packet)

        # 4. Contract oracle detects breaking signature drift
        old_c = {"core.py": sb_contract_oracle.extract_python_contracts((repo / "core.py").read_text(encoding="utf-8"))}
        new_src = "def compute_score(x: int, weight: float) -> float:\n    return float(x) * weight\n"
        new_c = {"core.py": sb_contract_oracle.extract_python_contracts(new_src)}
        diff = sb_contract_oracle.diff_contracts(old_c, new_c)
        self.assertTrue(diff["breaking"])

    def test_v7_memory_skills_loop_and_cache_guard_pipeline(self) -> None:
        notes = self.tmp_path / "notes"
        notes.mkdir()
        (notes / "adr-auth.md").write_text(
            "# Auth Token Rotation\nRotate bearer signing keys every 24 hours with zero downtime.\n",
            encoding="utf-8",
        )
        con = sb_hybrid_memory.open_db()
        try:
            idx = sb_hybrid_memory.index_dirs([("notes", notes)], con)
            self.assertEqual(idx["indexed"], 1)
            hits = sb_hybrid_memory.query_memory("bearer signing key rotation", con)
            self.assertEqual(len(hits), 1)
            self.assertIn("Auth Token Rotation", hits[0]["title"])
        finally:
            con.close()

        # Skill match + cache guard + loop breaker
        matched = sb_skill_match.match_skills("contract drift breaking schema", sb_skill_match.BUILTIN_SKILLS)
        self.assertTrue(matched)
        self.assertEqual(matched[0]["name"], "contract-oracle")

        audit = sb_cache_guard.audit_prefix_stability()
        self.assertTrue(audit["allStable"])

        sid = "v7-loop"
        for expected in ("ok", "ok", "warn", "block"):
            verdict = sb_loop_breaker.observe_tool(sid, "Bash", {}, "TypeError: bad operand at line 9")
            self.assertEqual(verdict["action"], expected)
        self.assertEqual(sb_loop_breaker.observe_tool(sid, "Bash", {"command": "pytest"}, "3 passed")["action"], "reset")

    def test_v7_autofix_codemod_precommit_and_sandbox_pipeline(self) -> None:
        repo = self.tmp_path / "refactor-repo"
        repo.mkdir()
        src = repo / "calc.py"
        src.write_text("def legacy_add(a, b):\n    return a + b\nval = legacy_add(1, 2)\n", encoding="utf-8")

        # Autofix language detection
        detected = sb_autofix.detect_tool(src, lambda name: f"/bin/{name}")
        self.assertEqual(detected["tool"], "ruff")

        # AST codemod rename-symbol with syntax validation
        cm = sb_ast_codemod.apply_codemod(
            repo,
            {"op": "rename-symbol", "from": "legacy_add", "to": "modern_add"},
            dry_run=False,
        )
        self.assertTrue(cm["ok"])
        self.assertEqual(cm["replacements"], 2)
        self.assertIn("def modern_add", src.read_text(encoding="utf-8"))

        # Precommit + shadow sandbox agree on clean vs dirty diffs
        clean_diff = (
            "diff --git a/calc.py b/calc.py\n--- a/calc.py\n+++ b/calc.py\n"
            "@@ -1,2 +1,2 @@\n-def legacy_add(a, b):\n+def modern_add(a, b):\n"
        )
        self.assertTrue(sb_git_precommit.run_staged_gate(repo, diff_text=clean_diff)["ok"])
        self.assertEqual(sb_shadow_sandbox.scan_diff_slop(clean_diff)["verdict"], "pass")

        fake_secret = "ghp_" + "1234567890abcdef1234567890abcdef1234"
        dirty_diff = (
            "diff --git a/calc.py b/calc.py\n--- a/calc.py\n+++ b/calc.py\n"
            f"@@ -1,0 +1,4 @@\n+TOKEN = '{fake_secret}'\n+try:\n+    x = 1\n+except Exception:\n+    pass\n"
        )
        self.assertFalse(sb_git_precommit.run_staged_gate(repo, diff_text=dirty_diff)["ok"])
        self.assertEqual(sb_shadow_sandbox.scan_diff_slop(dirty_diff)["verdict"], "fail")


if __name__ == "__main__":
    unittest.main()
