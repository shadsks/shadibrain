#!/usr/bin/env python3
"""Unit tests for boosters/sb_autofix.py: language auto-detection, dry-run,
diff-only, missing-binary handling, error squeezing, and safety skips.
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

import sb_autofix


def _fake_finder(available: dict[str, str]):
    return lambda name: available.get(name)


class TestBoosterAutofix(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_detect_tool_covers_all_five_languages_and_config_precedence(self) -> None:
        all_bins = _fake_finder({
            "ruff": "/bin/ruff",
            "biome": "/bin/biome",
            "eslint": "/bin/eslint",
            "gofmt": "/bin/gofmt",
            "rustfmt": "/bin/rustfmt",
        })

        py_file = self.root / "app.py"
        py_file.write_text("x = 1\n", encoding="utf-8")
        self.assertEqual(sb_autofix.detect_tool(py_file, all_bins)["tool"], "ruff")

        go_file = self.root / "main.go"
        go_file.write_text("package main\n", encoding="utf-8")
        self.assertEqual(sb_autofix.detect_tool(go_file, all_bins)["tool"], "gofmt")

        rs_file = self.root / "lib.rs"
        rs_file.write_text("fn main() {}\n", encoding="utf-8")
        self.assertEqual(sb_autofix.detect_tool(rs_file, all_bins)["tool"], "rustfmt")

        txt_file = self.root / "notes.txt"
        txt_file.write_text("plain text\n", encoding="utf-8")
        self.assertIsNone(sb_autofix.detect_tool(txt_file, all_bins)["tool"])

        # ESLint project config selects eslint over biome for JS/TS
        eslint_proj = self.root / "eslint-proj"
        eslint_proj.mkdir()
        (eslint_proj / "eslint.config.mjs").write_text("export default [];\n", encoding="utf-8")
        ts_file = eslint_proj / "index.ts"
        ts_file.write_text("export const x = 1;\n", encoding="utf-8")
        spec_eslint = sb_autofix.detect_tool(ts_file, all_bins)
        self.assertEqual(spec_eslint["tool"], "eslint")

        # Biome project config selects biome
        biome_proj = self.root / "biome-proj"
        biome_proj.mkdir()
        (biome_proj / "biome.json").write_text("{}\n", encoding="utf-8")
        js_file = biome_proj / "index.js"
        js_file.write_text("const y = 2;\n", encoding="utf-8")
        spec_biome = sb_autofix.detect_tool(js_file, all_bins)
        self.assertEqual(spec_biome["tool"], "biome")

        # Fallback to eslint when no config exists and only eslint binary is present
        no_cfg = self.root / "plain-js"
        no_cfg.mkdir()
        plain_js = no_cfg / "util.js"
        plain_js.write_text("module.exports = {};\n", encoding="utf-8")
        only_eslint = _fake_finder({"eslint": "/bin/eslint"})
        self.assertEqual(sb_autofix.detect_tool(plain_js, only_eslint)["tool"], "eslint")

    def test_build_command_uses_readonly_flags_for_dry_run_and_diff_only(self) -> None:
        all_bins = _fake_finder({
            "ruff": "/bin/ruff",
            "biome": "/bin/biome",
            "eslint": "/bin/eslint",
            "gofmt": "/bin/gofmt",
            "rustfmt": "/bin/rustfmt",
        })
        cases = [
            ("a.py", "--diff", "--fix"),
            ("a.go", "-d", "-w"),
            ("a.rs", "--check", None),
        ]
        for fname, ro_flag, rw_flag in cases:
            fp = self.root / fname
            fp.write_text("x\n", encoding="utf-8")
            _, cmd_ro = sb_autofix.build_command(fp, dry_run=True, bin_finder=all_bins)
            _, cmd_rw = sb_autofix.build_command(fp, dry_run=False, bin_finder=all_bins)
            self.assertIsNotNone(cmd_ro)
            self.assertIsNotNone(cmd_rw)
            self.assertIn(ro_flag, cmd_ro)
            if rw_flag:
                self.assertIn(rw_flag, cmd_rw)
                self.assertNotIn(rw_flag, cmd_ro)

    def test_missing_binary_skips_cleanly_without_error(self) -> None:
        fp = self.root / "main.go"
        fp.write_text("package main\nfunc main(){}\n", encoding="utf-8")
        res = sb_autofix.autofix_file(fp, bin_finder=_fake_finder({}))
        self.assertTrue(res["skipped"])
        self.assertEqual(res["tool"], "gofmt")
        self.assertEqual(res["missingBinary"], "gofmt")
        self.assertFalse(res["fixed"])
        self.assertEqual(res["errors"], [])

    def test_dry_run_and_diff_only_do_not_modify_file(self) -> None:
        fp = self.root / "sample.py"
        original = "import os\nx=1\n"
        fp.write_text(original, encoding="utf-8")
        seen_cmds: list[list[str]] = []

        def fake_runner(cmd: list[str], **_kwargs: object) -> subprocess.CompletedProcess[str]:
            seen_cmds.append(cmd)
            return subprocess.CompletedProcess(
                cmd, 1, stdout="--- a/sample.py\n+++ b/sample.py\n-import os\n", stderr=""
            )

        res_diff = sb_autofix.autofix_file(
            fp,
            diff_only=True,
            bin_finder=_fake_finder({"ruff": "/bin/ruff"}),
            runner=fake_runner,
        )
        self.assertFalse(res_diff["fixed"])
        self.assertIn("-import os", res_diff["diff"])
        self.assertEqual(res_diff["errors"], [])
        self.assertEqual(fp.read_text(encoding="utf-8"), original)
        self.assertIn("--diff", seen_cmds[0])

        res_dry = sb_autofix.autofix_file(
            fp,
            dry_run=True,
            bin_finder=_fake_finder({"ruff": "/bin/ruff"}),
            runner=fake_runner,
        )
        self.assertFalse(res_dry["fixed"])
        self.assertIn("-import os", res_dry["diff"])
        self.assertGreaterEqual(len(res_dry["errors"]), 1)
        self.assertEqual(fp.read_text(encoding="utf-8"), original)

    def test_apply_detects_fix_and_squeezes_errors_on_failure(self) -> None:
        fp = self.root / "bad.py"
        fp.write_text("x=1\n", encoding="utf-8")

        def fix_runner(cmd: list[str], **_kwargs: object) -> subprocess.CompletedProcess[str]:
            fp.write_text("x = 1\n", encoding="utf-8")
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

        res_ok = sb_autofix.autofix_file(
            fp,
            bin_finder=_fake_finder({"ruff": "/bin/ruff"}),
            runner=fix_runner,
        )
        self.assertTrue(res_ok["fixed"])
        self.assertEqual(res_ok["errors"], [])

        def fail_runner(cmd: list[str], **_kwargs: object) -> subprocess.CompletedProcess[str]:
            noisy = "\n".join(
                ["Found 30 errors.", "help: check docs", "bad.py:1:1 F401 unused"] * 25
            )
            return subprocess.CompletedProcess(cmd, 1, stdout=noisy, stderr="")

        res_err = sb_autofix.autofix_file(
            fp,
            bin_finder=_fake_finder({"ruff": "/bin/ruff"}),
            runner=fail_runner,
        )
        self.assertEqual(res_err["errors"], ["[ruff] bad.py:1:1 F401 unused"])

    def test_skips_ignored_dirs_large_files_and_handles_timeout(self) -> None:
        nm = self.root / "node_modules" / "pkg"
        nm.mkdir(parents=True)
        nm_file = nm / "index.js"
        nm_file.write_text("const a = 1;\n", encoding="utf-8")
        self.assertTrue(sb_autofix.autofix_file(nm_file)["skipped"])

        big = self.root / "huge.py"
        big.write_bytes(b"#" * (sb_autofix.MAX_FILE_BYTES + 16))
        self.assertTrue(sb_autofix.autofix_file(big)["skipped"])

        fp = self.root / "slow.py"
        fp.write_text("x = 1\n", encoding="utf-8")

        def timeout_runner(cmd: list[str], **_kwargs: object) -> subprocess.CompletedProcess[str]:
            raise subprocess.TimeoutExpired(cmd=cmd, timeout=0.5)

        res = sb_autofix.autofix_file(
            fp,
            timeout=0.5,
            bin_finder=_fake_finder({"ruff": "/bin/ruff"}),
            runner=timeout_runner,
        )
        self.assertTrue(any("timed out" in e for e in res["errors"]))

    def test_cli_detect_json_and_squeeze(self) -> None:
        fp = self.root / "cli_demo.rs"
        fp.write_text("fn main() {}\n", encoding="utf-8")
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = sb_autofix.main(["detect", str(fp), "--json"])
        self.assertEqual(rc, 0)
        parsed = json.loads(buf.getvalue())
        self.assertEqual(parsed["language"], "rust")
        self.assertEqual(parsed["tool"], "rustfmt")

        squeezed = sb_autofix.squeeze_errors(
            "Found 5 errors\n  --> foo.rs:1:1\nfoo.rs:1:1 err A\nfoo.rs:1:1 err A\nfoo.rs:2:1 err B\n",
            max_lines=2,
        )
        self.assertEqual(squeezed, ["foo.rs:1:1 err A", "foo.rs:2:1 err B"])


if __name__ == "__main__":
    unittest.main()
