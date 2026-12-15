#!/usr/bin/env python3
"""AST round-trip, syntax-preservation, and atomic-rollback tests for sb_ast_codemod.py."""

from __future__ import annotations

import ast
import importlib.util
import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "boosters"))

import sb_ast_codemod


class TestBoosterCodemod(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_rename_symbol_python_preserves_strings_comments_and_ast(self) -> None:
        fp = self.root / "billing.py"
        fp.write_text(
            '"""Module mentioning compute_tax in docstring."""\n'
            "# keep compute_tax comment intact\n"
            "def compute_tax(amount: int) -> int:\n"
            '    label = "compute_tax"\n'
            "    return amount * 2 if label else 0\n"
            "\n"
            "result = compute_tax(10)\n",
            encoding="utf-8",
        )
        res = sb_ast_codemod.apply_codemod(
            self.root,
            {"op": "rename-symbol", "from": "compute_tax", "to": "calculate_tax"},
        )
        self.assertTrue(res["ok"])
        self.assertEqual(res["changedFiles"], 1)
        self.assertEqual(res["replacements"], 2)

        updated = fp.read_text(encoding="utf-8")
        tree = ast.parse(updated)
        fn_names = [n.name for n in ast.walk(tree) if isinstance(n, ast.FunctionDef)]
        self.assertEqual(fn_names, ["calculate_tax"])
        self.assertIn('"""Module mentioning compute_tax in docstring."""', updated)
        self.assertIn("# keep compute_tax comment intact", updated)
        self.assertIn('label = "compute_tax"', updated)
        self.assertIn("result = calculate_tax(10)", updated)

    def test_rename_symbol_js_skips_strings_templates_and_comments(self) -> None:
        fp = self.root / "client.ts"
        fp.write_text(
            "// oldToken in line comment\n"
            "/* oldToken in block comment */\n"
            "export function fetchData(oldToken: string): string {\n"
            "  const a = 'oldToken';\n"
            '  const b = "oldToken";\n'
            "  const c = `prefix oldToken suffix`;\n"
            "  return oldToken + a + b + c;\n"
            "}\n",
            encoding="utf-8",
        )
        res = sb_ast_codemod.apply_codemod(
            self.root,
            {"op": "rename-symbol", "from": "oldToken", "to": "authToken"},
        )
        self.assertTrue(res["ok"])
        self.assertEqual(res["replacements"], 2)
        updated = fp.read_text(encoding="utf-8")
        self.assertIn("// oldToken in line comment", updated)
        self.assertIn("/* oldToken in block comment */", updated)
        self.assertIn("const a = 'oldToken';", updated)
        self.assertIn('const b = "oldToken";', updated)
        self.assertIn("const c = `prefix oldToken suffix`;", updated)
        self.assertIn("export function fetchData(authToken: string): string {", updated)
        self.assertIn("return authToken + a + b + c;", updated)
        self.assertIsNone(sb_ast_codemod._verify_js_syntax(updated))

    def test_add_import_python_respects_docstring_future_and_is_idempotent(self) -> None:
        fp = self.root / "worker.py"
        fp.write_text(
            "#!/usr/bin/env python3\n"
            '"""Worker module docstring."""\n'
            "from __future__ import annotations\n"
            "import os\n"
            "\n"
            "def run() -> str:\n"
            "    return os.getcwd()\n",
            encoding="utf-8",
        )
        spec = {"op": "add-import", "module": "pathlib", "symbols": ["Path"]}
        res1 = sb_ast_codemod.apply_codemod(self.root, spec)
        self.assertTrue(res1["ok"])
        self.assertEqual(res1["changedFiles"], 1)

        updated = fp.read_text(encoding="utf-8")
        tree = ast.parse(updated)
        self.assertEqual(ast.get_docstring(tree), "Worker module docstring.")
        lines = updated.splitlines()
        self.assertLess(lines.index("from __future__ import annotations"), lines.index("from pathlib import Path"))
        self.assertLess(lines.index("import os"), lines.index("from pathlib import Path"))

        # Second run is a clean no-op
        res2 = sb_ast_codemod.apply_codemod(self.root, spec)
        self.assertTrue(res2["ok"])
        self.assertEqual(res2["changedFiles"], 0)
        self.assertEqual(fp.read_text(encoding="utf-8"), updated)

    def test_add_import_js_esm_and_cjs_idempotent(self) -> None:
        esm = self.root / "mod.mjs"
        esm.write_text(
            "// Header comment\n"
            "import path from 'node:path';\n"
            "\n"
            "export const p = path.sep;\n",
            encoding="utf-8",
        )
        cjs = self.root / "legacy.cjs"
        cjs.write_text(
            "'use strict';\n"
            "const fs = require('node:fs');\n"
            "\n"
            "module.exports = { fs };\n",
            encoding="utf-8",
        )

        res_esm = sb_ast_codemod.apply_codemod(
            self.root,
            {"op": "add-import", "module": "node:crypto", "symbols": ["createHash"], "globs": ["*.mjs"]},
        )
        self.assertTrue(res_esm["ok"])
        self.assertIn("import { createHash } from 'node:crypto';", esm.read_text(encoding="utf-8"))

        res_cjs = sb_ast_codemod.apply_codemod(
            self.root,
            {"op": "add-import", "module": "node:crypto", "symbols": ["createHash"], "globs": ["*.cjs"]},
        )
        self.assertTrue(res_cjs["ok"])
        self.assertIn("const { createHash } = require('node:crypto');", cjs.read_text(encoding="utf-8"))

        # Idempotent re-run
        again = sb_ast_codemod.apply_codemod(
            self.root,
            {"op": "add-import", "module": "node:crypto", "symbols": ["createHash"]},
        )
        self.assertTrue(again["ok"])
        self.assertEqual(again["changedFiles"], 0)

    def test_guard_clause_python_preserves_docstring_indentation_and_behavior(self) -> None:
        fp = self.root / "parser.py"
        fp.write_text(
            "class Parser:\n"
            "    def parse(self, payload: str | None) -> list[str]:\n"
            '        """Split payload into tokens."""\n'
            "        return payload.split()\n",
            encoding="utf-8",
        )
        spec = {
            "op": "guard-clause",
            "func": "parse",
            "condition": "not payload",
            "returnValue": "[]",
        }
        res = sb_ast_codemod.apply_codemod(self.root, spec)
        self.assertTrue(res["ok"])
        self.assertEqual(res["replacements"], 1)

        updated = fp.read_text(encoding="utf-8")
        ast.parse(updated)
        mod_spec = importlib.util.spec_from_file_location("_codemod_parser_test", fp)
        self.assertIsNotNone(mod_spec)
        self.assertIsNotNone(mod_spec.loader)
        mod = importlib.util.module_from_spec(mod_spec)
        mod_spec.loader.exec_module(mod)
        parser = mod.Parser()
        self.assertEqual(parser.parse.__doc__, "Split payload into tokens.")
        self.assertEqual(parser.parse(None), [])
        self.assertEqual(parser.parse("a b"), ["a", "b"])

        # Idempotent re-run
        res2 = sb_ast_codemod.apply_codemod(self.root, spec)
        self.assertEqual(res2["changedFiles"], 0)

    def test_guard_clause_js_function_and_arrow_idempotent(self) -> None:
        fp = self.root / "handler.ts"
        fp.write_text(
            "export async function handleReq(req: any): Promise<any> {\n"
            "  return req.body;\n"
            "}\n"
            "\n"
            "export const transform = (input: string | null) => {\n"
            "  return input.trim();\n"
            "};\n",
            encoding="utf-8",
        )
        res1 = sb_ast_codemod.apply_codemod(
            self.root,
            {"op": "guard-clause", "func": "handleReq", "condition": "!req", "returnValue": "null"},
        )
        res2 = sb_ast_codemod.apply_codemod(
            self.root,
            {"op": "guard-clause", "func": "transform", "condition": "!input", "returnValue": "''"},
        )
        self.assertTrue(res1["ok"])
        self.assertTrue(res2["ok"])

        updated = fp.read_text(encoding="utf-8")
        self.assertIn("if (!req) { return null; }", updated)
        self.assertIn("if (!input) { return ''; }", updated)
        self.assertIsNone(sb_ast_codemod._verify_js_syntax(updated))

        # Idempotent re-run
        res3 = sb_ast_codemod.apply_codemod(
            self.root,
            {"op": "guard-clause", "func": "handleReq", "condition": "!req", "returnValue": "null"},
        )
        self.assertEqual(res3["changedFiles"], 0)

    def test_replace_import_and_rename_kwarg_roundtrip(self) -> None:
        py = self.root / "service.py"
        py.write_text(
            "from legacy.http import fetch\n"
            "fetch(url='https://example.com', timeout_s=5)\n"
            "other(timeout_s=10)\n",
            encoding="utf-8",
        )
        js = self.root / "web.js"
        js.write_text("import { fetch } from 'legacy/http';\n", encoding="utf-8")

        r1 = sb_ast_codemod.apply_codemod(
            self.root,
            {"op": "replace-import", "from": "legacy.http", "to": "core.http", "globs": ["*.py"]},
        )
        r2 = sb_ast_codemod.apply_codemod(
            self.root,
            {"op": "replace-import", "from": "legacy/http", "to": "core/http", "globs": ["*.js"]},
        )
        r3 = sb_ast_codemod.apply_codemod(
            self.root,
            {"op": "rename-kwarg", "func": "fetch", "from": "timeout_s", "to": "timeout"},
        )
        self.assertTrue(r1["ok"] and r2["ok"] and r3["ok"])
        py_text = py.read_text(encoding="utf-8")
        self.assertIn("from core.http import fetch", py_text)
        self.assertIn("fetch(url='https://example.com', timeout=5)", py_text)
        self.assertIn("other(timeout_s=10)", py_text)
        self.assertIn("from 'core/http'", js.read_text(encoding="utf-8"))
        ast.parse(py_text)

    def test_atomic_rollback_on_syntax_error_leaves_all_files_untouched(self) -> None:
        good = self.root / "good.py"
        bad = self.root / "bad.py"
        good_orig = "VAL = 1\n"
        bad_orig = "def f():\n    return VAL\n"
        good.write_text(good_orig, encoding="utf-8")
        bad.write_text(bad_orig, encoding="utf-8")

        # Regex introduces invalid Python syntax in bad.py while matching good.py cleanly
        res = sb_ast_codemod.apply_codemod(
            self.root,
            {"op": "regex-replace", "pattern": r"return VAL", "replacement": "return (VAL"},
        )
        self.assertFalse(res["ok"])
        self.assertTrue(res["rolledBack"])
        self.assertEqual(res["changedFiles"], 0)
        self.assertEqual(good.read_text(encoding="utf-8"), good_orig)
        self.assertEqual(bad.read_text(encoding="utf-8"), bad_orig)

        # Also catches unbalanced JS brace
        js = self.root / "broken.js"
        js_orig = "export function ok() { return 1; }\n"
        js.write_text(js_orig, encoding="utf-8")
        res_js = sb_ast_codemod.apply_codemod(
            self.root,
            {"op": "regex-replace", "pattern": r"\}", "replacement": ""},
        )
        self.assertFalse(res_js["ok"])
        self.assertTrue(res_js["rolledBack"])
        self.assertEqual(js.read_text(encoding="utf-8"), js_orig)

    def test_dry_run_and_cli_spec_json(self) -> None:
        fp = self.root / "demo.py"
        orig = "def old_fn():\n    return 1\n"
        fp.write_text(orig, encoding="utf-8")

        spec = json.dumps({"op": "rename-symbol", "from": "old_fn", "to": "new_fn"})
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = sb_ast_codemod.main(["--cwd", str(self.root), "--spec", spec, "--dry-run", "--json"])
        self.assertEqual(rc, 0)
        payload = json.loads(buf.getvalue())
        self.assertTrue(payload["ok"])
        self.assertTrue(payload["dryRun"])
        self.assertEqual(payload["replacements"], 1)
        self.assertTrue(any("-def old_fn():" in d for d in payload["previewDiffs"]))
        # Dry-run never writes to disk
        self.assertEqual(fp.read_text(encoding="utf-8"), orig)


if __name__ == "__main__":
    unittest.main()
