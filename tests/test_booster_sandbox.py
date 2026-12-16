#!/usr/bin/env python3
"""Tests for boosters/sb_shadow_sandbox.py: worktree isolation, guaranteed cleanup
on failure, slop scanning, isolated preflight, and O(log H) hunk bisect.
"""

from __future__ import annotations

import io
import json
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "boosters"))

import sb_shadow_sandbox


def _init_git_repo(root: Path) -> None:
    subprocess.run(["git", "init", "-q", "--template="], cwd=str(root), check=True)
    subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=str(root), check=True)
    subprocess.run(["git", "config", "user.name", "Test User"], cwd=str(root), check=True)


def _worktree_count(root: Path) -> int:
    r = subprocess.run(
        ["git", "worktree", "list", "--porcelain"],
        cwd=str(root),
        capture_output=True,
        text=True,
        check=True,
    )
    return sum(1 for ln in r.stdout.splitlines() if ln.startswith("worktree "))


class TestBoosterSandbox(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        _init_git_repo(self.root)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_isolated_worktree_isolates_edits_and_cleans_up_on_exception(self) -> None:
        main_file = self.root / "app.py"
        main_file.write_text("VALUE = 1\n", encoding="utf-8")
        subprocess.run(["git", "add", "app.py"], cwd=str(self.root), check=True)
        subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=str(self.root), check=True)

        # Leave a dirty edit in main working tree
        main_file.write_text("VALUE = 2\n", encoding="utf-8")

        captured_tmp: Path | None = None
        with self.assertRaises(ValueError), sb_shadow_sandbox.IsolatedWorktree(self.root) as wt:
            captured_tmp = wt.tmp_dir
            self.assertIsNotNone(wt.wt_dir)
            self.assertTrue(wt.wt_dir.is_dir())
            # Worktree starts clean at HEAD, unaffected by dirty working tree
            self.assertEqual((wt.wt_dir / "app.py").read_text(encoding="utf-8"), "VALUE = 1\n")
            (wt.wt_dir / "app.py").write_text("VALUE = 999\n", encoding="utf-8")
            raise ValueError("simulated crash inside sandbox")

        # Main working tree untouched and temp worktree fully cleaned up
        self.assertEqual(main_file.read_text(encoding="utf-8"), "VALUE = 2\n")
        self.assertIsNotNone(captured_tmp)
        self.assertFalse(captured_tmp.exists())
        self.assertEqual(_worktree_count(self.root), 1)

    def test_slop_mode_flags_blocking_and_allows_low_severity_only(self) -> None:
        bad_line = "except RuntimeError: " + "pass"
        bad_diff = (
            "diff --git a/a.py b/a.py\n"
            "--- a/a.py\n"
            "+++ b/a.py\n"
            "@@ -1,0 +1,1 @@\n"
            f"+{bad_line}\n"
        )
        res_bad = sb_shadow_sandbox.scan_diff_slop(bad_diff)
        self.assertEqual(res_bad["verdict"], "fail")
        self.assertEqual(res_bad["blockingCount"], 1)

        em_diff = (
            "diff --git a/notes.md b/notes.md\n"
            "--- a/notes.md\n"
            "+++ b/notes.md\n"
            "@@ -1,0 +1,1 @@\n"
            f"+Hello {chr(0x2014)} world\n"
        )
        res_em = sb_shadow_sandbox.scan_diff_slop(em_diff)
        self.assertEqual(res_em["verdict"], "pass")
        self.assertEqual(res_em["blockingCount"], 0)
        self.assertEqual(res_em["findings"][0]["rule"], "em_dash")

    def test_preflight_isolated_passes_on_valid_change_and_catches_syntax_error(self) -> None:
        (self.root / "calc.py").write_text("def add(a, b):\n    return a + b\n", encoding="utf-8")
        (self.root / "test_calc.py").write_text(
            "import unittest\n"
            "from calc import add\n"
            "class T(unittest.TestCase):\n"
            "    def test_add(self):\n"
            "        self.assertEqual(add(2, 3), 5)\n",
            encoding="utf-8",
        )
        subprocess.run(["git", "add", "."], cwd=str(self.root), check=True)
        subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=str(self.root), check=True)

        # Valid dirty change
        (self.root / "calc.py").write_text("def add(a, b):\n    return (a + b)\n", encoding="utf-8")
        res_ok = sb_shadow_sandbox.run_preflight(self.root, run_tests=True, isolated=True)
        self.assertEqual(res_ok["verdict"], "pass")
        self.assertTrue(res_ok["tests"]["ran"])
        self.assertTrue(res_ok["tests"]["isolated"])
        self.assertTrue(res_ok["tests"]["ok"])
        self.assertEqual(_worktree_count(self.root), 1)

        # Introduce syntax error
        (self.root / "calc.py").write_text("def add(a, b:\n    return a + b\n", encoding="utf-8")
        res_bad = sb_shadow_sandbox.run_preflight(self.root, run_tests=True, isolated=True)
        self.assertEqual(res_bad["verdict"], "fail")
        self.assertEqual(len(res_bad["syntaxErrors"]), 1)
        self.assertEqual(_worktree_count(self.root), 1)

    def test_bisect_isolates_exact_failing_hunk_without_mutating_working_tree(self) -> None:
        (self.root / "mod_a.py").write_text("def fa(x):\n    return x + 1\n", encoding="utf-8")
        (self.root / "mod_b.py").write_text("def fb(x):\n    return x + 2\n", encoding="utf-8")
        (self.root / "mod_c.py").write_text("def fc(x):\n    return x + 3\n", encoding="utf-8")
        (self.root / "test_mods.py").write_text(
            "import unittest\n"
            "from mod_a import fa\n"
            "from mod_b import fb\n"
            "from mod_c import fc\n"
            "class T(unittest.TestCase):\n"
            "    def test_all(self):\n"
            "        self.assertEqual(fa(1), 2)\n"
            "        self.assertEqual(fb(1), 3)\n"
            "        self.assertEqual(fc(1), 4)\n",
            encoding="utf-8",
        )
        subprocess.run(["git", "add", "."], cwd=str(self.root), check=True)
        subprocess.run(["git", "commit", "-q", "-m", "baseline"], cwd=str(self.root), check=True)

        # Dirty all 3 files; only mod_b breaks the test
        a_dirty = "def fa(x):\n    return (x + 1)\n"
        b_dirty = "def fb(x):\n    return x - 99\n"
        c_dirty = "def fc(x):\n    return (x + 3)\n"
        (self.root / "mod_a.py").write_text(a_dirty, encoding="utf-8")
        (self.root / "mod_b.py").write_text(b_dirty, encoding="utf-8")
        (self.root / "mod_c.py").write_text(c_dirty, encoding="utf-8")

        cmd = f'"{sys.executable}" -m unittest test_mods.py'
        res = sb_shadow_sandbox.bisect_hunks(self.root, cmd)
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["totalHunks"], 3)
        self.assertEqual(res["culpritFile"], "mod_b.py")
        self.assertLessEqual(res["bisectRuns"], 4)

        # Verify caller's dirty working tree is 100% preserved and worktree cleaned up
        self.assertEqual((self.root / "mod_a.py").read_text(encoding="utf-8"), a_dirty)
        self.assertEqual((self.root / "mod_b.py").read_text(encoding="utf-8"), b_dirty)
        self.assertEqual((self.root / "mod_c.py").read_text(encoding="utf-8"), c_dirty)
        self.assertEqual(_worktree_count(self.root), 1)

    def test_cli_slop_and_bisect_skip_on_clean_repo(self) -> None:
        (self.root / "ok.py").write_text("X = 1\n", encoding="utf-8")
        subprocess.run(["git", "add", "."], cwd=str(self.root), check=True)
        subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=str(self.root), check=True)

        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = sb_shadow_sandbox.main(["slop", "--cwd", str(self.root), "--json"])
        self.assertEqual(rc, 0)
        self.assertEqual(json.loads(buf.getvalue())["verdict"], "pass")

        buf2 = io.StringIO()
        with redirect_stdout(buf2):
            rc2 = sb_shadow_sandbox.main(["bisect", "--cwd", str(self.root), "--cmd", "true", "--json"])
        self.assertEqual(rc2, 1)
        self.assertFalse(json.loads(buf2.getvalue())["ok"])


if __name__ == "__main__":
    unittest.main()
