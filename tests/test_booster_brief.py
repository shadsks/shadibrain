#!/usr/bin/env python3
"""Tests for boosters/sb_brief_compiler.py: budget enforcement (<8k cap),
graceful truncation, canonical section ordering, Done-when/Never-touch/Stop-if
schema validation, secret masking, and corrupt-input handling.
"""

from __future__ import annotations

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "boosters"))

import sb_brief_compiler as compiler


class TestBoosterBrief(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.repo = Path(self._tmp.name)
        (self.repo / "auth.py").write_text(
            "class TokenStore:\n"
            "    def get(self, key: str) -> str:\n"
            "        return key\n\n"
            "def verify_token(tok: str) -> bool:\n"
            "    return bool(tok)\n",
            encoding="utf-8",
        )
        (self.repo / "api.py").write_text(
            "from auth import verify_token\n\n"
            "def handle_request(tok: str) -> int:\n"
            "    return 200 if verify_token(tok) else 401\n",
            encoding="utf-8",
        )
        (self.repo / "test_api.py").write_text(
            "from api import handle_request\n\n"
            "def test_ok():\n"
            "    assert handle_request('x') == 200\n",
            encoding="utf-8",
        )

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_compile_brief_canonical_section_ordering_and_ast_symbols(self) -> None:
        raw = (
            "Refactor auth.py to add expiry validation. "
            "Please be concise and accurate. Do not use em-dashes."
        )
        res = compiler.compile_brief(raw, self.repo, task_id="T11", token_budget=4000)
        self.assertTrue(res["validation"]["valid"], res["validation"])
        self.assertGreaterEqual(res["boilerplateStripped"], 2)
        self.assertNotIn("em-dashes", res["compiled"].lower())
        self.assertIn("cls TokenStore (L1-3)", res["compiled"])
        self.assertIn("fn verify_token (L5-6)", res["compiled"])
        self.assertIn("4000 tokens", res["compiled"])

        # Sections must follow canonical order strictly
        parsed_names = [name for name, _ in compiler.parse_brief_sections(res["compiled"])]
        indices = [compiler.CANONICAL_ORDER.index(n) for n in parsed_names]
        self.assertEqual(indices, sorted(indices), f"Non-canonical section order: {parsed_names}")
        self.assertEqual(parsed_names[:4], ["Objective", "Done when", "Never touch", "Stop if"])

    def test_budget_enforcement_trims_optional_sections_before_contract_clauses(self) -> None:
        # Add several extra files so optional sections are large
        for i in range(6):
            (self.repo / f"caller_{i}.py").write_text(
                f"from auth import verify_token\ndef fn_{i}(): return verify_token('a')\n",
                encoding="utf-8",
            )
        res = compiler.compile_brief(
            "Update auth.py validation logic and preserve backwards compatibility for callers.",
            self.repo,
            max_chars=520,
        )
        self.assertLessEqual(res["chars"], 520)
        self.assertTrue(res["truncated"])
        self.assertTrue(res["compiled"].endswith("</worker-ir>"))
        self.assertTrue(res["validation"]["valid"], res["validation"])
        # All 4 contract clauses survived intact
        for clause in ("Objective:", "Done when:", "Never touch:", "Stop if:"):
            self.assertIn(clause, res["compiled"])

    def test_hard_8k_char_cap_clamps_oversize_requests_and_huge_inputs(self) -> None:
        huge_brief = "Update auth.py. " + ("Detailed requirement clause. " * 600)
        err_buf = io.StringIO()
        with contextlib.redirect_stderr(err_buf):
            res = compiler.compile_brief(huge_brief, self.repo, max_chars=25000)
        self.assertIn("exceeds hard cap", err_buf.getvalue().lower())
        self.assertLess(res["chars"], 8000)
        self.assertEqual(res["maxChars"], compiler.HARD_MAX_CHARS)
        self.assertTrue(res["truncated"])
        self.assertTrue(res["compiled"].endswith("</worker-ir>"))
        self.assertTrue(res["validation"]["valid"], res["validation"])

    def test_schema_validation_enforces_required_clauses_and_rejects_placeholders(self) -> None:
        missing = "<worker-ir>\nObjective: Update auth.py\nDone when: tests pass cleanly\n</worker-ir>"
        rep_missing = compiler.validate_brief_schema(missing)
        self.assertFalse(rep_missing["valid"])
        joined = " | ".join(rep_missing["errors"])
        self.assertIn("Never touch", joined)
        self.assertIn("Stop if", joined)

        placeholder = (
            "<worker-ir>\n"
            "Objective: Update auth.py\n"
            "Done when: TBD\n"
            "Never touch: none\n"
            "Stop if: ...\n"
            "</worker-ir>"
        )
        rep_ph = compiler.validate_brief_schema(placeholder)
        self.assertFalse(rep_ph["valid"])
        self.assertGreaterEqual(len(rep_ph["errors"]), 3)

        duplicate_clauses = (
            "<worker-ir>\n"
            "Objective: Update auth.py safely\n"
            "Done when: run tests and stop\n"
            "Never touch: run tests and stop\n"
            "Stop if: three failures in a row\n"
            "</worker-ir>"
        )
        rep_dup = compiler.validate_brief_schema(duplicate_clauses)
        self.assertFalse(rep_dup["valid"])
        self.assertTrue(any("distinct" in e for e in rep_dup["errors"]))

    def test_schema_validation_detects_out_of_order_sections_and_scope_conflicts(self) -> None:
        out_of_order = (
            "<worker-ir>\n"
            "Objective: Refactor auth.py safely\n"
            "Never touch: lockfiles and deployment manifests\n"
            "Done when: unit tests pass with exit code 0\n"
            "Stop if: three identical failures occur\n"
            "</worker-ir>"
        )
        rep = compiler.validate_brief_schema(out_of_order)
        self.assertFalse(rep["valid"])
        self.assertTrue(any("out-of-order" in e for e in rep["errors"]))

        conflict = (
            "<worker-ir>\n"
            "Objective: Refactor auth.py safely\n"
            "Done when: unit tests pass with exit code 0\n"
            "Never touch: auth.py or lockfiles\n"
            "Stop if: three identical failures occur\n"
            "Targets: auth.py\n"
            "</worker-ir>"
        )
        rep_conflict = compiler.validate_brief_schema(conflict)
        self.assertTrue(rep_conflict["valid"])
        self.assertTrue(any("auth.py" in w for w in rep_conflict["warnings"]))

    def test_secret_redaction_and_task_id_attribute_escaping(self) -> None:
        secret = "ghp" + "_1234567890abcdef1234567890abcdef1234"
        res = compiler.compile_brief(
            f"Update auth.py\nTOKEN={secret}",
            self.repo,
            task_id='T1" onclick="bad',
        )
        self.assertNotIn(secret, res["compiled"])
        self.assertIn("[REDACTED", res["compiled"])
        self.assertIn("&quot;", res["compiled"].splitlines()[0])

    def test_secret_redaction_in_clauses_and_task_id(self) -> None:
        secret = "ghp" + "_abcdef1234567890abcdef1234567890abcd"
        cases = [
            {"done_when": f"verify auth with {secret}"},
            {"never_touch": f"do not expose {secret} in lockfiles"},
            {"stop_if": f"token {secret} fails validation"},
            {"task_id": f"T9-{secret}"},
        ]
        for kwargs in cases:
            with self.subTest(kwargs=list(kwargs.keys())):
                res = compiler.compile_brief("Update auth.py safely", self.repo, **kwargs)
                self.assertNotIn(secret, res["compiled"])
                self.assertIn("[REDACTED", res["compiled"])

    def test_secret_masking_preserves_clause_wording_and_distinctness(self) -> None:
        tok_a = "ghp" + "_11112222333344445555666677778888aaaa"
        tok_b = "ghp" + "_99998888777766665555444433332222bbbb"
        res = compiler.compile_brief(
            "Update auth.py validation logic",
            self.repo,
            done_when=f"verify login passes without {tok_a} in logs",
            never_touch=f"do not commit {tok_b} into deploy config",
            stop_if="three consecutive test failures occur",
        )
        self.assertTrue(res["validation"]["valid"], res["validation"])
        self.assertNotIn(tok_a, res["compiled"])
        self.assertNotIn(tok_b, res["compiled"])
        self.assertIn("verify login passes without [REDACTED github_token] in logs", res["compiled"])
        self.assertIn("do not commit [REDACTED github_token] into deploy config", res["compiled"])

    def test_private_key_span_masking_hides_one_line_pem_body_and_preserves_prefix(self) -> None:
        pem_begin = "-----BEGIN " + "RSA PRIVATE KEY-----"
        pem_end = "-----END " + "RSA PRIVATE KEY-----"
        pem_body = "MIIE" + "owIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo"

        # One-line escaped PEM (as found in .env or JSON) masks header, body, and end marker
        one_line = f'Update auth.py\nKEY="{pem_begin}\\n{pem_body}\\n{pem_end}"'
        res_one = compiler.compile_brief(one_line, self.repo)
        self.assertNotIn(pem_body, res_one["compiled"])
        self.assertNotIn(pem_begin, res_one["compiled"])
        self.assertNotIn(pem_end, res_one["compiled"])
        self.assertIn('KEY="[REDACTED private_key]"', res_one["compiled"])

        # Header-only line is masked cleanly
        hdr_only = f"Update auth.py\n{pem_begin}"
        res_hdr = compiler.compile_brief(hdr_only, self.repo)
        self.assertNotIn(pem_begin, res_hdr["compiled"])
        self.assertIn("[REDACTED private_key]", res_hdr["compiled"])

        # Prefix text before the key is preserved, and missing END masks through end of line
        prefix_no_end = f"Update auth.py\nkeep-prefix {pem_begin}\\n{pem_body}"
        res_no_end = compiler.compile_brief(prefix_no_end, self.repo)
        self.assertNotIn(pem_body, res_no_end["compiled"])
        self.assertIn("keep-prefix [REDACTED private_key]", res_no_end["compiled"])

        # Prefix and suffix around a complete one-line PEM are both preserved
        prefix_with_end = f"Update auth.py\nkeep-prefix {pem_begin}\\n{pem_body}\\n{pem_end} keep-suffix"
        res_both = compiler.compile_brief(prefix_with_end, self.repo)
        self.assertNotIn(pem_body, res_both["compiled"])
        self.assertIn("keep-prefix [REDACTED private_key] keep-suffix", res_both["compiled"])

        # Multi-line paired PEM across separate lines masks the body and keeps surrounding text
        multi_line = f"Update auth.py\nkeep-before\n{pem_begin}\n{pem_body}\n{pem_end}\nkeep-after"
        res_multi = compiler.compile_brief(multi_line, self.repo)
        self.assertNotIn(pem_body, res_multi["compiled"])
        self.assertNotIn(pem_begin, res_multi["compiled"])
        self.assertNotIn(pem_end, res_multi["compiled"])
        self.assertIn("keep-before\n[REDACTED private_key]\nkeep-after", res_multi["compiled"])

    def test_trailing_dashes_masked_for_dash_accepting_token_rules(self) -> None:
        cases = [
            ("jwt_token", "eyJ" + "hbGciOiJIUzI1NiJ9" + ".eyJ" + "zdWIiOiIxMjM0NTY3ODkwIn0" + "." + "abcdef1234sig--"),
            ("openai_api_key", "sk-" + "proj-" + "1234567890abcdefghij--"),
            ("google_api_key", "AIza" + "SyD1234567890abcdefghijklmnop--"),
            ("google_oauth", "ya29" + "." + "a0AfH6SM1234567890abcd--"),
            ("slack_token", "xox" + "b-" + "1234567890123456--"),
        ]
        for rule_name, token in cases:
            with self.subTest(rule=rule_name):
                res = compiler.compile_brief(f"Update auth.py\nval={token} ok", self.repo)
                self.assertNotIn(token, res["compiled"])
                self.assertIn(f"val=[REDACTED {rule_name}] ok", res["compiled"])
                self.assertNotIn(f"[REDACTED {rule_name}]-", res["compiled"])

    def test_long_task_id_is_capped_and_preserves_headers_at_min_budget(self) -> None:
        long_id = "T-" + ("x" * 200)
        res = compiler.compile_brief(
            "Update auth.py validation logic",
            self.repo,
            task_id=long_id,
            max_chars=compiler.MIN_MAX_CHARS,
        )
        self.assertLessEqual(res["chars"], compiler.MIN_MAX_CHARS)
        first_line = res["compiled"].splitlines()[0]
        self.assertLessEqual(len(first_line), len('<worker-ir id="">') + compiler.MAX_TASK_ID_CHARS)
        for header in ("Objective:", "Done when:", "Never touch:", "Stop if:"):
            self.assertIn(header, res["compiled"])
        self.assertTrue(res["compiled"].endswith("</worker-ir>"))
        self.assertTrue(res["validation"]["valid"], res["validation"])

        # Escaping quotes does not exceed the cap or leave a partial HTML entity
        quote_id = '"' * 40
        res_q = compiler.compile_brief(
            "Update auth.py validation logic",
            self.repo,
            task_id=quote_id,
            max_chars=compiler.MIN_MAX_CHARS,
        )
        q_header = res_q["compiled"].splitlines()[0]
        self.assertLessEqual(len(q_header), len('<worker-ir id="">') + compiler.MAX_TASK_ID_CHARS)
        self.assertNotIn("&quo\"", q_header)
        self.assertTrue(res_q["validation"]["valid"], res_q["validation"])

    def test_oversized_contract_clauses_survive_within_cap(self) -> None:
        done_huge = "tests pass for " + ("a" * 9000)
        never_huge = "never edit " + ("b" * 9000)
        stop_huge = "stop immediately on " + ("c" * 9000)
        for cap in (240, 1800, compiler.HARD_MAX_CHARS):
            with self.subTest(cap=cap):
                res = compiler.compile_brief(
                    "Update auth.py validation logic",
                    self.repo,
                    max_chars=cap,
                    done_when=done_huge,
                    never_touch=never_huge,
                    stop_if=stop_huge,
                )
                self.assertLessEqual(res["chars"], cap)
                self.assertTrue(res["truncated"])
                for header in ("Objective:", "Done when:", "Never touch:", "Stop if:"):
                    self.assertIn(header, res["compiled"])
                self.assertTrue(res["compiled"].endswith("</worker-ir>"))
                self.assertTrue(res["validation"]["valid"], res["validation"])

    def test_cli_validate_and_strict_modes_handle_corrupt_json_safely(self) -> None:
        # Strict compile fails with exit 2 when overridden with placeholder clause
        out_strict = io.StringIO()
        with contextlib.redirect_stdout(out_strict):
            rc = compiler.main([
                "--brief", "Update auth.py",
                "--cwd", str(self.repo),
                "--done-when", "TBD",
                "--strict",
                "--json",
            ])
        self.assertEqual(rc, 2)
        self.assertFalse(json.loads(out_strict.getvalue())["validation"]["valid"])

        # Valid JSON brief passes --validate
        valid_json = self.repo / "brief.json"
        valid_json.write_text(
            json.dumps(
                {
                    "objective": "Add token expiry validation in auth.py",
                    "doneWhen": "python -m unittest test_api.py passes",
                    "neverTouch": "files outside auth.py and test_api.py",
                    "stopIf": "3 identical test failures or missing spec",
                }
            ),
            encoding="utf-8",
        )
        out_ok = io.StringIO()
        with contextlib.redirect_stdout(out_ok):
            rc_ok = compiler.main(["--validate", str(valid_json), "--json"])
        self.assertEqual(rc_ok, 0)
        self.assertTrue(json.loads(out_ok.getvalue())["valid"])

        # Corrupt JSON fails cleanly with stderr warning and exit 2
        bad_json = self.repo / "corrupt.json"
        bad_json.write_text("{broken json", encoding="utf-8")
        out_bad = io.StringIO()
        err_bad = io.StringIO()
        with contextlib.redirect_stdout(out_bad), contextlib.redirect_stderr(err_bad):
            rc_bad = compiler.main(["--validate", str(bad_json), "--json"])
        self.assertEqual(rc_bad, 2)
        self.assertIn("corrupt json", err_bad.getvalue().lower())
        self.assertFalse(json.loads(out_bad.getvalue())["valid"])


if __name__ == "__main__":
    unittest.main()
