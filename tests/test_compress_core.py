#!/usr/bin/env python3
"""Unit tests for ShadiBrain Token-Saver compression engine."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "compress"))

import core as compress_core


class TestCompressCore(unittest.TestCase):
    def test_test_output_preserves_all_failure_lines_and_collapses_passes(self) -> None:
        raw = "\n".join(
            [f"test_case_{i} ... ok" for i in range(40)]
            + [
                "FAIL: test_auth_token",
                "Traceback (most recent call last):",
                "  File \"auth.py\", line 12, in verify",
                "AssertionError: expected 200 got 401",
                "Ran 41 tests in 0.2s",
                "FAILED (failures=1)",
            ]
        )
        res = compress_core.compress_output("python -m unittest", raw)
        self.assertEqual(res["processor"], "test_output")
        self.assertIn("FAIL: test_auth_token", res["output"])
        self.assertIn("AssertionError: expected 200 got 401", res["output"])
        self.assertGreater(res["savedPct"], 50.0)

    def test_redacts_secrets_and_detects_binary(self) -> None:
        fake = "ghp_" + "1234567890abcdef1234567890abcdef1234"
        res = compress_core.compress_output("git log", f"token={fake}\n")
        self.assertNotIn(fake, res["output"])
        self.assertIn("[REDACTED]", res["output"])
        self.assertTrue(compress_core.is_binary_bytes(b"\x89PNG\r\n\x00\x00"))
        self.assertFalse(compress_core.is_binary_bytes(b"plain utf8 text"))


if __name__ == "__main__":
    unittest.main()
