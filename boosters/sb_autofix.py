#!/usr/bin/env python3
"""ShadiBrain Booster: Deterministic Zero-Token Auto-Fix & Error-Squeeze Runner.

1. Auto-detects language and project linter/formatter config (ruff, eslint, biome,
   gofmt, rustfmt) and runs zero-token fixes before spending LLM turns on formatting.
2. Squeezes verbose compiler/test/lint stderr/stdout into <=15 deduplicated
   file:line: message lines.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

SKIP_RE = re.compile(
    r"(?:^|/)(?:node_modules|\.git|dist|build|target|\.venv|venv|__pycache__)(?:/|$)",
    re.IGNORECASE,
)
MAX_FILE_BYTES = 1_048_576
MAX_SQUEEZE_LINES = 15

PY_EXTS = {".py", ".pyi"}
JS_TS_EXTS = {".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx"}
BIOME_ONLY_EXTS = {".json", ".jsonc", ".css"}
GO_EXTS = {".go"}
RUST_EXTS = {".rs"}

BIOME_CONFIGS = ("biome.json", "biome.jsonc")
ESLINT_CONFIGS = (
    "eslint.config.js",
    "eslint.config.mjs",
    "eslint.config.cjs",
    "eslint.config.ts",
    ".eslintrc",
    ".eslintrc.js",
    ".eslintrc.cjs",
    ".eslintrc.json",
    ".eslintrc.yml",
    ".eslintrc.yaml",
)

BinFinder = Callable[[str], str | None]
CmdRunner = Callable[..., subprocess.CompletedProcess[str]]


def bin_dir() -> Path:
    env = os.environ.get("SHADIBRAIN_BIN_DIR", "").strip()
    if env:
        return Path(env)
    home_env = os.environ.get("SHADIBRAIN_HOME", "").strip()
    if home_env:
        return Path(home_env) / "bin"
    return Path.home() / ".claude" / "shadibrain" / "bin"


def find_bin(name: str) -> str | None:
    exe = f"{name}.exe" if os.name == "nt" else name
    cand = bin_dir() / exe
    if cand.is_file():
        return str(cand)
    return shutil.which(name)


def has_file_upward(start: Path, names: tuple[str, ...]) -> bool:
    cur = start.resolve()
    for _ in range(24):
        if any((cur / n).exists() for n in names):
            return True
        if (cur / ".git").exists() or cur.parent == cur:
            break
        cur = cur.parent
    return False


def squeeze_errors(text: str, max_lines: int = MAX_SQUEEZE_LINES) -> list[str]:
    """Deduplicate and compress verbose tool/compiler output to crisp error lines."""
    seen: set[str] = set()
    kept: list[str] = []
    for raw in (text or "").splitlines():
        line = raw.strip()
        if not line:
            continue
        if re.match(
            r"^(?:Found \d+ error|\[\*\]|help:|note:|-->|\||\s*\^+|at\s+node:|at\s+internal/)",
            line,
            re.IGNORECASE,
        ):
            continue
        norm = re.sub(r"\s+", " ", line)
        if norm in seen:
            continue
        seen.add(norm)
        kept.append(norm[:220])
        if len(kept) >= max_lines:
            break
    return kept


def detect_tool(file_path: Path, bin_finder: BinFinder | None = None) -> dict[str, Any]:
    """Auto-detect the language and preferred zero-token formatter/linter for a file."""
    fp = file_path.resolve()
    ext = fp.suffix.lower()
    finder = bin_finder or find_bin

    def _result(language: str, tool: str, reason: str) -> dict[str, Any]:
        exe = finder(tool)
        return {
            "file": str(fp),
            "language": language,
            "tool": tool,
            "binary": exe,
            "available": bool(exe),
            "reason": reason,
        }

    if ext in PY_EXTS:
        return _result("python", "ruff", "extension .py/.pyi")

    if ext in JS_TS_EXTS:
        has_biome = has_file_upward(fp.parent, BIOME_CONFIGS)
        has_eslint = has_file_upward(fp.parent, ESLINT_CONFIGS)
        if has_biome:
            return _result("javascript/typescript", "biome", "biome config detected")
        if has_eslint:
            return _result("javascript/typescript", "eslint", "eslint config detected")
        if finder("biome"):
            return _result("javascript/typescript", "biome", "default js/ts tool (biome available)")
        if finder("eslint"):
            return _result("javascript/typescript", "eslint", "fallback js/ts tool (eslint available)")
        return _result("javascript/typescript", "biome", "default js/ts tool (binary missing)")

    if ext in BIOME_ONLY_EXTS:
        return _result("web/config", "biome", f"extension {ext}")

    if ext in GO_EXTS:
        return _result("go", "gofmt", "extension .go")

    if ext in RUST_EXTS:
        return _result("rust", "rustfmt", "extension .rs")

    return {
        "file": str(fp),
        "language": "unknown",
        "tool": None,
        "binary": None,
        "available": False,
        "reason": f"unsupported extension {ext or '(none)'}",
    }


def build_command(
    file_path: Path,
    dry_run: bool = False,
    diff_only: bool = False,
    bin_finder: BinFinder | None = None,
) -> tuple[dict[str, Any], list[str] | None]:
    """Build the exact argv list for the auto-detected tool in apply, dry-run, or diff-only mode."""
    fp = file_path.resolve()
    spec = detect_tool(fp, bin_finder=bin_finder)
    tool = spec["tool"]
    exe = spec["binary"]
    if not tool or not exe:
        return spec, None

    readonly = dry_run or diff_only
    if tool == "ruff":
        if readonly:
            return spec, [exe, "check", "--diff", "--no-cache", str(fp)]
        return spec, [exe, "check", "--fix", "--output-format", "concise", "--no-cache", str(fp)]

    if tool == "biome":
        if readonly:
            return spec, [exe, "check", "--reporter=summary", str(fp)]
        return spec, [exe, "check", "--write", "--reporter=summary", str(fp)]

    if tool == "eslint":
        if readonly:
            return spec, [exe, "--fix-dry-run", "--format", "compact", str(fp)]
        return spec, [exe, "--fix", "--format", "compact", str(fp)]

    if tool == "gofmt":
        if readonly:
            return spec, [exe, "-d", str(fp)]
        return spec, [exe, "-w", str(fp)]

    if tool == "rustfmt":
        if readonly:
            return spec, [exe, "--check", str(fp)]
        return spec, [exe, str(fp)]

    return spec, None


def autofix_file(
    file_path: Path,
    timeout: float = 4.0,
    dry_run: bool = False,
    diff_only: bool = False,
    bin_finder: BinFinder | None = None,
    runner: CmdRunner | None = None,
) -> dict[str, Any]:
    fp = file_path.resolve()
    base: dict[str, Any] = {
        "file": str(fp),
        "language": "unknown",
        "tool": None,
        "skipped": False,
        "fixed": False,
        "dryRun": dry_run,
        "diffOnly": diff_only,
        "missingBinary": None,
        "diff": "",
        "errors": [],
    }
    if not fp.is_file() or SKIP_RE.search(fp.as_posix()):
        base["skipped"] = True
        return base
    if fp.stat().st_size > MAX_FILE_BYTES:
        base["skipped"] = True
        return base

    finder = bin_finder or find_bin
    exec_run = runner or subprocess.run
    spec, cmd = build_command(fp, dry_run=dry_run, diff_only=diff_only, bin_finder=finder)
    base["language"] = spec["language"]
    base["tool"] = spec["tool"]
    if spec["tool"] and not spec["available"]:
        base["skipped"] = True
        base["missingBinary"] = spec["tool"]
        return base
    if not cmd:
        base["skipped"] = True
        return base

    tool = str(spec["tool"])
    before = fp.read_bytes()
    try:
        r = exec_run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except subprocess.TimeoutExpired:
        base["errors"] = [f"[{tool}] timed out after {timeout}s"]
        return base
    except OSError as exc:
        base["errors"] = [f"[{tool}] execution failed: {exc}"]
        return base

    combined = "\n".join(part for part in (r.stdout or "", r.stderr or "") if part).strip()
    if dry_run or diff_only:
        base["diff"] = combined
        if r.returncode != 0 and not diff_only:
            base["errors"] = [f"[{tool}] {ln}" for ln in squeeze_errors(combined)]
        return base

    if r.returncode != 0:
        base["errors"] = [f"[{tool}] {ln}" for ln in squeeze_errors(combined)]

    after = fp.read_bytes()
    base["fixed"] = after != before
    return base


def autofix_files(
    paths: list[Path],
    timeout: float = 4.0,
    dry_run: bool = False,
    diff_only: bool = False,
    bin_finder: BinFinder | None = None,
    runner: CmdRunner | None = None,
) -> list[dict[str, Any]]:
    return [
        autofix_file(
            p,
            timeout=timeout,
            dry_run=dry_run,
            diff_only=diff_only,
            bin_finder=bin_finder,
            runner=runner,
        )
        for p in paths
    ]


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        prog="sb_autofix.py",
        description="Zero-token autofix runner (ruff, eslint, biome, gofmt, rustfmt) and error squeezer",
    )
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_fix = sub.add_parser("fix", help="Autofix one or more files and print squeezed errors")
    p_fix.add_argument("files", nargs="+")
    p_fix.add_argument("--dry-run", action="store_true", help="Check without modifying files")
    p_fix.add_argument("--diff-only", action="store_true", help="Emit diff without writing")
    p_fix.add_argument("--timeout", type=float, default=4.0)
    p_fix.add_argument("--json", action="store_true")

    p_det = sub.add_parser("detect", help="Detect language and formatter/linter for a file")
    p_det.add_argument("file")
    p_det.add_argument("--json", action="store_true")

    p_sq = sub.add_parser("squeeze", help="Squeeze verbose error text from stdin")
    p_sq.add_argument("--max-lines", type=int, default=MAX_SQUEEZE_LINES)
    args = ap.parse_args(argv)

    if args.cmd == "squeeze":
        raw = sys.stdin.read()
        for ln in squeeze_errors(raw, max_lines=args.max_lines):
            print(ln)
        return 0

    if args.cmd == "detect":
        spec = detect_tool(Path(args.file))
        if args.json:
            print(json.dumps(spec, indent=2))
        else:
            status = "available" if spec["available"] else "missing"
            print(f"{spec['language']} -> {spec['tool'] or 'none'} ({status}; {spec['reason']})")
        return 0

    if args.cmd == "fix":
        results = autofix_files(
            [Path(f) for f in args.files],
            timeout=args.timeout,
            dry_run=args.dry_run,
            diff_only=args.diff_only,
        )
        if args.json:
            payload: Any = results[0] if len(results) == 1 else results
            print(json.dumps(payload, indent=2))
        else:
            for res in results:
                if res["diff"]:
                    print(res["diff"])
                for err in res["errors"]:
                    print(err, file=sys.stderr)
        has_errors = any(res["errors"] for res in results)
        return 2 if has_errors else 0
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
