#!/usr/bin/env python3
"""Unit and fixture tests for tools/migrate/brain_swap_import.py."""

from __future__ import annotations

import contextlib
import io
import json
import os
import sqlite3
import stat
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "tools" / "migrate"))

import brain_swap_import as bsi

SCHEMA = """
CREATE TABLE observations (
    id INTEGER PRIMARY KEY,
    project TEXT,
    created_at TEXT,
    title TEXT,
    subtitle TEXT,
    type TEXT,
    narrative TEXT,
    text TEXT,
    facts TEXT,
    concepts TEXT,
    files_read TEXT,
    files_modified TEXT,
    memory_session_id TEXT,
    prompt_number INTEGER,
    generated_by_model TEXT,
    metadata TEXT
);
CREATE TABLE session_summaries (
    id INTEGER PRIMARY KEY,
    project TEXT,
    created_at TEXT,
    request TEXT,
    investigated TEXT,
    learned TEXT,
    completed TEXT,
    next_steps TEXT,
    notes TEXT,
    files_read TEXT,
    files_edited TEXT,
    memory_session_id TEXT,
    prompt_number INTEGER
);
CREATE TABLE sdk_sessions (
    id INTEGER PRIMARY KEY,
    project TEXT
);
CREATE TABLE user_prompts (
    id INTEGER PRIMARY KEY,
    session_db_id INTEGER,
    content_session_id TEXT,
    prompt_number INTEGER,
    created_at TEXT,
    prompt_text TEXT
);
CREATE TABLE work_state_entries (
    id INTEGER PRIMARY KEY,
    project TEXT,
    created_at TEXT,
    list_name TEXT,
    fields TEXT
);
CREATE TABLE tool_uses (id INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE deliverables (id INTEGER PRIMARY KEY, title TEXT);
"""


def seed_fixture(root: Path) -> tuple[Path, Path, Path]:
    """Create isolated db_dir, mem0.json, and empty vault directory."""
    db_dir = root / "claude-mem"
    db_dir.mkdir(parents=True)
    (db_dir / "settings.json").write_text('{"mode":"legacy"}\n', encoding="utf-8")
    (db_dir / "chroma").mkdir()
    (db_dir / "chroma" / "skip.bin").write_bytes(b"ignored")

    con = sqlite3.connect(db_dir / "claude-mem.db")
    con.executescript(SCHEMA)
    con.execute("INSERT INTO sdk_sessions(id, project) VALUES (1, 'demo-app')")
    secret_gh = "ghp_" + "1234567890abcdef1234567890abcdef1234"
    em = chr(0x2014)
    con.execute(
        """INSERT INTO observations VALUES (
            10, 'demo-app', '2026-11-20T10:00:00Z', 'Auth token note',
            'Sub', 'decision', ?, NULL, '["fact one"]', '["auth"]',
            '["src/a.js"]', '["src/b.js"]', 'sess-abc', 1, 'sonnet', NULL
        )""",
        (f"Rotated {secret_gh} {em} see dev@private-corp.io and doc@example.com",),
    )
    con.execute(
        """INSERT INTO session_summaries VALUES (
            20, 'demo-app', '2026-11-20T11:00:00Z', 'Migrate memory store',
            'Checked SQLite', 'Use atomic backups', 'Exported notes', 'Verify', NULL,
            '["src/a.js"]', '["src/b.js"]', 'sess-abc', 2
        )"""
    )
    con.execute(
        """INSERT INTO user_prompts VALUES (
            30, 1, 'content-12345678', 1, '2026-11-20T10:05:00Z',
            'Please migrate password=my_raw_pass_999 safely'
        )"""
    )
    con.execute(
        """INSERT INTO work_state_entries VALUES (
            40, 'demo-app', '2026-11-20T10:15:00Z', 'tasks',
            '{"status": "done", "owner": "api_key = MY_ENV_KEY"}'
        )"""
    )
    con.execute("INSERT INTO tool_uses VALUES (1, 'Read')")
    con.execute("INSERT INTO deliverables VALUES (1, 'report.md')")
    con.commit()
    con.close()

    mem0_file = root / "mem0.json"
    mem0_payload = {
        "count": 2,
        "data": [
            {
                "id": "mem00001-aaaa-bbbb",
                "memory": "Prefer zero-dependency CLI tools.",
                "created_at": "2026-11-19T08:00:00Z",
                "categories": ["engineering"],
                "metadata": {"type": "preference"},
            },
            {
                "id": "mem00002-cccc-dddd",
                "memory": "Keep token budget under 700 tokens.",
                "created_at": "2026-11-20T09:00:00Z",
                "categories": ["budget"],
            },
        ],
    }
    mem0_file.write_text(json.dumps(mem0_payload), encoding="utf-8")

    vault = root / "vault"
    vault.mkdir()
    return db_dir, mem0_file, vault


def run_main(argv: list[str]) -> tuple[int, dict]:
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = bsi.main(argv)
    return rc, json.loads(buf.getvalue())


class TestBrainSwapImport(unittest.TestCase):
    def test_redaction_preserves_identifiers_and_allowlisted_emails(self) -> None:
        bsi.REDACTION_COUNTS.clear()
        gh = "ghp_" + "abcdef1234567890abcdef1234567890abcd"
        aws = "AKIA" + "IOSFODNN7EXAMPLE"
        sample = (
            f"tok={gh} aws={aws} password=real_pass_1234 "
            f"api_key=MY_ENV_VAR user=alice@corp.net ok=doc@example.com "
            f"left {chr(0x2014)} right"
        )
        out = bsi.clean(sample)
        self.assertNotIn(gh, out)
        self.assertNotIn(aws, out)
        self.assertNotIn("real_pass_1234", out)
        self.assertNotIn("alice@corp.net", out)
        self.assertIn("api_key=MY_ENV_VAR", out)
        self.assertIn("doc@example.com", out)
        self.assertIn("left, right", out)
        self.assertGreaterEqual(bsi.REDACTION_COUNTS["github-token"], 1)
        self.assertGreaterEqual(bsi.REDACTION_COUNTS["aws-key"], 1)
        self.assertGreaterEqual(bsi.REDACTION_COUNTS["em-dash-replaced"], 1)

    def test_proj_key_sanitizes_windows_devices_and_dots(self) -> None:
        self.assertEqual(bsi.proj_key("CON"), "CON_")
        self.assertEqual(bsi.proj_key("nul.txt"), "nul_.txt")
        self.assertEqual(bsi.proj_key(".hidden/sub"), "dot-hidden")
        self.assertEqual(bsi.proj_key("a:b*c?"), "a-b-c-")
        self.assertEqual(bsi.proj_key(""), "unknown")

    def test_dry_run_preview_and_backup_manifest_write_nothing_to_vault_or_archive(self) -> None:
        with tempfile.TemporaryDirectory(prefix="sb-bsi-dry-") as td:
            root = Path(td)
            db_dir, mem0_file, vault = seed_fixture(root)
            archive = root / "out" / "archive.zip"
            manifest_out = root / "out" / "backup-manifest.json"

            rc, rep = run_main(
                [
                    "--vault",
                    str(vault),
                    "--db-dir",
                    str(db_dir),
                    "--mem0-json",
                    str(mem0_file),
                    "--archive",
                    str(archive),
                    "--manifest-out",
                    str(manifest_out),
                    "--dry-run",
                ]
            )
            self.assertEqual(rc, 0)
            self.assertTrue(rep["dry_run"])
            self.assertGreater(rep["write_stats"]["created"], 0)
            self.assertGreater(len(rep["diff_preview"]), 0)
            self.assertFalse(archive.exists(), "dry-run must not create archive")
            self.assertEqual(list(vault.iterdir()), [], "dry-run must not touch vault")
            self.assertTrue(manifest_out.exists())
            saved = json.loads(manifest_out.read_text(encoding="utf-8"))
            self.assertEqual(saved["schema_version"], 1)
            self.assertTrue(saved["dry_run"])
            self.assertEqual(saved["mem0_records"], 2)

    def test_full_import_idempotency_final_restore_and_readonly_protection(self) -> None:
        with tempfile.TemporaryDirectory(prefix="sb-bsi-full-") as td:
            root = Path(td)
            db_dir, mem0_file, vault = seed_fixture(root)
            archive = root / "out" / "final-archive.zip"
            manifest_out = root / "out" / "manifest.json"
            try:
                rc, rep = run_main(
                    [
                        "--vault",
                        str(vault),
                        "--db-dir",
                        str(db_dir),
                        "--mem0-json",
                        str(mem0_file),
                        "--archive",
                        str(archive),
                        "--manifest-out",
                        str(manifest_out),
                        "--final",
                    ]
                )
                self.assertEqual(rc, 0)
                self.assertFalse(rep["dry_run"])
                self.assertEqual(rep["restore_test"]["quick_check"], "ok")
                self.assertEqual(rep["mem0_notes"], 2)
                self.assertTrue(archive.exists())
                self.assertTrue(bsi.readme_path(archive).exists())

                # Verify chroma/ was excluded and settings.json was archived
                with zipfile.ZipFile(archive) as z:
                    names = z.namelist()
                    self.assertIn("claude-mem-files/settings.json", names)
                    self.assertFalse(any("chroma" in n for n in names))

                # Secrets were scrubbed in vault notes while identifiers survived
                all_notes = "\n".join(
                    p.read_text(encoding="utf-8") for p in vault.rglob("*.md")
                )
                self.assertNotIn("1234567890abcdef1234567890abcdef1234", all_notes)
                self.assertNotIn("my_raw_pass_999", all_notes)
                self.assertNotIn("dev@private-corp.io", all_notes)
                self.assertIn("MY_ENV_KEY", all_notes)
                self.assertIn("doc@example.com", all_notes)

                # Read-only final archive refuses overwrite even with --force
                with self.assertRaises(SystemExit) as cm:
                    bsi.main(
                        [
                            "--vault",
                            str(vault),
                            "--db-dir",
                            str(db_dir),
                            "--mem0-from-archive",
                            str(archive),
                            "--archive",
                            str(archive),
                            "--force",
                        ]
                    )
                self.assertIn("read-only", str(cm.exception))

                # Second import to a new archive path is idempotent (all vault notes unchanged)
                archive2 = root / "out" / "archive2.zip"
                rc2, rep2 = run_main(
                    [
                        "--vault",
                        str(vault),
                        "--db-dir",
                        str(db_dir),
                        "--mem0-from-archive",
                        str(archive),
                        "--archive",
                        str(archive2),
                    ]
                )
                self.assertEqual(rc2, 0)
                self.assertEqual(rep2["write_stats"].get("created", 0), 0)
                self.assertEqual(rep2["write_stats"].get("updated", 0), 0)
                self.assertGreater(rep2["write_stats"]["unchanged"], 0)
            finally:
                for p in (archive, bsi.readme_path(archive)):
                    if p.exists():
                        os.chmod(p, stat.S_IWRITE | stat.S_IREAD)


if __name__ == "__main__":
    unittest.main()
