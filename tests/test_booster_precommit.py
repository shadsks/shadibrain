#!/usr/bin/env python3
"""Unit and git-integration tests for boosters/sb_git_precommit.py:
secret leaks, swallowed errors, weakened tests, AST/JS taint flows,
staged-diff hunk scoping, and inline/file allowlist directives.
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

import sb_git_precommit


def _make_diff(filename: str, added_lines: list[str], start_line: int = 1, removed_lines: list[str] | None = None) -> str:
    rem = removed_lines or []
    body = [f"-{r}" for r in rem] + [f"+{a}" for a in added_lines]
    return "\n".join([
        f"diff --git a/{filename} b/{filename}",
        f"--- a/{filename}",
        f"+++ b/{filename}",
        f"@@ -{start_line},{len(rem)} +{start_line},{len(added_lines)} @@",
        *body,
    ]) + "\n"


class TestBoosterPrecommit(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_detects_secret_leaks_and_ignores_benign_env_refs(self) -> None:
        fake_aws = "AKIA" + "IOSFODNN7EXAMPLE"
        fake_gh = "ghp" + "_" + "1234567890abcdef1234567890abcdef"
        fake_pem = "-----BEGIN " + "RSA PRIVATE KEY-----"
        fake_url = "postgres://admin:" + "synthetic_pass_99" + "@db.internal:5432/app"

        diff = _make_diff("config.py", [
            f'AWS_KEY = "{fake_aws}"',
            f'GH_TOKEN = "{fake_gh}"',
            f'KEY_HDR = "{fake_pem}"',
            f'DB_URL = "{fake_url}"',
        ])
        res = sb_git_precommit.run_staged_gate(self.root, diff_text=diff)
        self.assertFalse(res["ok"])
        rules = {f["rule"] for f in res["findings"]}
        self.assertTrue({"aws_access_key", "github_token", "private_key", "url_credentials"}.issubset(rules))

        benign = _make_diff("safe.py", [
            'API_KEY = os.environ["API_KEY"]',
            'SECRET = "[REDACTED]"',
            'PUBLIC_ID = "item_001"',
        ])
        ok_res = sb_git_precommit.run_staged_gate(self.root, diff_text=benign)
        self.assertTrue(ok_res["ok"])
        self.assertEqual(ok_res["findings"], [])

    def test_dlp_detects_trailing_dash_tokens_without_truncating_match(self) -> None:
        cases = [
            ("jwt_token", "eyJ" + "hbGciOiJIUzI1NiJ9" + ".eyJ" + "zdWIiOiIxMjM0NTY3ODkwIn0" + "." + "12345678--"),
            ("openai_api_key", "sk-" + "proj-" + "123456789012345678--"),
            ("google_api_key", "AIza" + "1234567890123456789012345678--"),
            ("google_oauth", "ya29" + "." + "123456789012345678--"),
            ("slack_token", "xox" + "b-" + "12345678901234--"),
        ]
        for rule_name, token in cases:
            with self.subTest(rule=rule_name):
                hits = sb_git_precommit.scan_dlp_line(f'TOKEN = "{token}"')
                self.assertEqual(len(hits), 1)
                self.assertEqual(hits[0]["rule"], rule_name)
                self.assertTrue(hits[0]["preview"].endswith("--"), hits[0])

    def test_detects_swallowed_errors_and_weakened_tests(self) -> None:
        swallow_inline = "except ValueError: " + "pass"
        swallow_js = "try { run(); } catch (err) " + "{}"
        diff_py = _make_diff("worker.py", [
            "try:",
            "    work()",
            "except RuntimeError:",
            "    " + "pass",
            swallow_inline,
        ])
        res_py = sb_git_precommit.run_staged_gate(self.root, diff_text=diff_py)
        self.assertFalse(res_py["ok"])
        swallow_hits = [f for f in res_py["findings"] if f["rule"] == "swallowed_error"]
        self.assertEqual(len(swallow_hits), 2)

        diff_js = _make_diff("client.js", [swallow_js])
        res_js = sb_git_precommit.run_staged_gate(self.root, diff_text=diff_js)
        self.assertFalse(res_js["ok"])
        self.assertEqual(res_js["findings"][0]["rule"], "swallowed_error")

        diff_test = _make_diff(
            "tests/test_math.py",
            added_lines=["assert True"],
            removed_lines=["assert add(1, 2) == 3", "assert add(0, 0) == 0"],
        )
        res_test = sb_git_precommit.run_staged_gate(self.root, diff_text=diff_test)
        self.assertFalse(res_test["ok"])
        self.assertTrue(any(f["rule"] == "weakened_test" for f in res_test["findings"]))

    def test_detects_python_and_js_taint_flows(self) -> None:
        py_file = self.root / "api.py"
        py_lines = [
            "import subprocess",
            "def handle(request):",
            "    cmd = request.args.get('cmd')",
            "    return subprocess.run(cmd, shell=True)",
        ]
        py_file.write_text("\n".join(py_lines) + "\n", encoding="utf-8")
        py_diff = _make_diff("api.py", py_lines, start_line=1)

        res_warn = sb_git_precommit.run_staged_gate(self.root, diff_text=py_diff)
        self.assertTrue(res_warn["ok"])  # taint is warning unless strict_taint=True
        self.assertTrue(any(f["category"] == "taint" for f in res_warn["findings"]))

        res_strict = sb_git_precommit.run_staged_gate(self.root, diff_text=py_diff, strict_taint=True)
        self.assertFalse(res_strict["ok"])
        self.assertTrue(any("taint_flow" in b for b in res_strict["blocking"]))

        js_file = self.root / "view.js"
        js_lines = [
            "function render(req, el) {",
            "  const html = req.query.bio;",
            "  el.innerHTML = html;",
            "}",
        ]
        js_file.write_text("\n".join(js_lines) + "\n", encoding="utf-8")
        js_diff = _make_diff("view.js", js_lines, start_line=1)
        res_js = sb_git_precommit.run_staged_gate(self.root, diff_text=js_diff, strict_taint=True)
        self.assertFalse(res_js["ok"])
        self.assertTrue(any(f["sink"] == "innerHTML" for f in res_js["findings"]))

    def test_hunk_scoping_ignores_untouched_legacy_taint_lines(self) -> None:
        py_file = self.root / "legacy.py"
        py_file.write_text(
            "def old_handler(request):\n"
            "    expr = request.args.get('q')\n"
            "    return eval(expr)\n"
            "\n"
            "def clean_helper(x):\n"
            "    return x + 1\n",
            encoding="utf-8",
        )
        # Only line 6 is in the staged diff hunk; line 3 is pre-existing untouched debt
        diff_clean_hunk = _make_diff("legacy.py", ["    return x + 1"], start_line=6)
        scoped = sb_git_precommit.run_staged_gate(self.root, diff_text=diff_clean_hunk, scope_to_hunks=True)
        self.assertEqual(scoped["findings"], [])

        # With scope_to_hunks=False (--all-lines), legacy line 3 IS reported
        full = sb_git_precommit.run_staged_gate(self.root, diff_text=diff_clean_hunk, scope_to_hunks=False)
        self.assertEqual(len(full["findings"]), 1)
        self.assertEqual(full["findings"][0]["line"], 3)

    def test_allowlist_inline_directives_and_config_file(self) -> None:
        swallow_allowed = "except KeyError: " + "pass  # shadibrain-allow: swallowed_error"
        diff = _make_diff("opt.py", [swallow_allowed])
        res = sb_git_precommit.run_staged_gate(self.root, diff_text=diff)
        self.assertTrue(res["ok"])
        self.assertEqual(res["findings"], [])
        self.assertEqual(len(res["suppressed"]), 1)
        self.assertEqual(res["suppressed"][0]["suppressedBy"], "inline-directive")

        # Config file ignorePaths + ignoreRules
        cfg = self.root / ".shadibrain-precommit.json"
        cfg.write_text(
            json.dumps({"ignorePaths": ["fixtures/*"], "ignoreRules": ["stub_or_todo"]}),
            encoding="utf-8",
        )
        fake_gh = "ghp" + "_" + "abcdef1234567890abcdef1234567890"
        diff_fixture = _make_diff("fixtures/sample.py", [f'TOKEN = "{fake_gh}"'])
        res_cfg = sb_git_precommit.run_staged_gate(self.root, diff_text=diff_fixture)
        self.assertTrue(res_cfg["ok"])
        self.assertEqual(res_cfg["suppressed"][0]["suppressedBy"], "ignorePaths")

    def test_live_git_staged_commit_gate_and_cli_json(self) -> None:
        subprocess.run(["git", "init", "-q", "--template="], cwd=str(self.root), check=True)
        subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=str(self.root), check=True)
        subprocess.run(["git", "config", "user.name", "Test User"], cwd=str(self.root), check=True)

        clean = self.root / "app.py"
        clean.write_text("def ok():\n    return 42\n", encoding="utf-8")
        subprocess.run(["git", "add", "app.py"], cwd=str(self.root), check=True)

        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = sb_git_precommit.main(["--cwd", str(self.root), "--json"])
        self.assertEqual(rc, 0)
        data = json.loads(buf.getvalue())
        self.assertTrue(data["ok"])
        self.assertEqual(data["stagedFiles"], ["app.py"])


if __name__ == "__main__":
    unittest.main()
