#!/usr/bin/env python3
"""ShadiBrain Booster: Deterministic Zero-Token Auto-Fix & Error-Squeeze Runner.

1. Auto-fixes mechanical lint/formatting issues immediately after Write/Edit
   using already-installed zero-token CLI binaries (e.g., ruff, biome) before
   spending LLM tokens on formatting turns.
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


def _basic_command(
    fp: Path,
    dry_run: bool,
    diff_only: bool,
    bin_finder: BinFinder,
) -> tuple[str | None, list[str] | None, str | None]:
    ext = fp.suffix.lower()
    if ext == ".py":
        exe = bin_finder("ruff")
        if not exe:
            return "ruff", None, "ruff"
        if dry_run or diff_only:
            return "ruff", [exe, "check", "--diff", "--no-cache", str(fp)], None
        return (
            "ruff",
            [exe, "check", "--fix", "--output-format", "concise", "--no-cache", str(fp)],
            None,
        )
    if ext in {".js", ".jsx", ".ts", ".tsx", ".json", ".css"}:
        exe = bin_finder("biome")
        if not exe:
            return "biome", None, "biome"
        if dry_run or diff_only:
            return "biome", [exe, "check", "--reporter=summary", str(fp)], None
        return "biome", [exe, "check", "--write", "--reporter=summary", str(fp)], None
    return None, None, None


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
    tool, cmd, missing = _basic_command(fp, dry_run, diff_only, finder)
    base["tool"] = tool
    if missing:
        base["skipped"] = True
        base["missingBinary"] = missing
        return base
    if not cmd:
        base["skipped"] = True
        return base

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


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        prog="sb_autofix.py",
        description="Zero-token autofix runner and error-output squeezer",
    )
    sub = ap.add_subparsers(dest="cmd", required=True)
    p_fix = sub.add_parser("fix", help="Autofix a file and print squeezed remaining errors")
    p_fix.add_argument("file")
    p_fix.add_argument("--dry-run", action="store_true", help="Check without modifying files")
    p_fix.add_argument("--diff-only", action="store_true", help="Emit diff without writing")
    p_fix.add_argument("--timeout", type=float, default=4.0)
    p_fix.add_argument("--json", action="store_true")

    p_sq = sub.add_parser("squeeze", help="Squeeze verbose error text from stdin")
    p_sq.add_argument("--max-lines", type=int, default=MAX_SQUEEZE_LINES)
    args = ap.parse_args(argv)

    if args.cmd == "squeeze":
        raw = sys.stdin.read()
        for ln in squeeze_errors(raw, max_lines=args.max_lines):
            print(ln)
        return 0

    if args.cmd == "fix":
        res = autofix_file(
            Path(args.file),
            timeout=args.timeout,
            dry_run=args.dry_run,
            diff_only=args.diff_only,
        )
        if args.json:
            print(json.dumps(res, indent=2))
        else:
            if res["diff"]:
                print(res["diff"])
            for err in res["errors"]:
                print(err, file=sys.stderr)
        return 2 if res["errors"] else 0
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
