#!/usr/bin/env python3
"""shadibrain Booster: Zero-Token Pre-Spawn Context Packer (<100ms, 0 LLM tokens).

Inspects a task brief + repo cwd and packs a compact <auto-context> block (<=1,200 chars):
  - Detected project test runner command
  - Compact git status -sb
  - Extracted function/class/interface signatures for files mentioned in the brief
Eliminates 2-4 blind worker discovery turns before a single cloud token is spent.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
from pathlib import Path

MAX_PACK_CHARS = 1200
PATH_TOKEN_RE = re.compile(
    r"(?:[A-Za-z0-9_.-]+[\\/])+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,6}|\b[A-Za-z0-9_-]+\.(?:py|js|mjs|cjs|ts|tsx|jsx|rs|go|json|md|css|html)\b"
)
SIG_RE = re.compile(
    r"^\s*(?:export\s+)?(?:async\s+)?(?:def|class|function|interface|type|const\s+\w+\s*=\s*\(|pub\s+(?:async\s+)?fn|fn|struct|enum|func)\s+[A-Za-z0-9_]+[^\r\n{;]{0,70}",
    re.MULTILINE,
)


def run_git(cwd: Path, args: list[str]) -> str:
    try:
        r = subprocess.run(["git", *args], cwd=str(cwd), capture_output=True, text=True, timeout=1.5, check=False)
        return r.stdout.strip() if r.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError):
        return ""


def detect_test_cmd(cwd: Path) -> str:
    pkg = cwd / "package.json"
    if pkg.is_file():
        try:
            scripts = json.loads(pkg.read_text(encoding="utf-8-sig")).get("scripts") or {}
            if "test" in scripts:
                return f"npm test ({scripts['test'][:60]})"
        except (OSError, ValueError):
            scripts = {}
    if (cwd / "pyproject.toml").is_file() or (cwd / "pytest.ini").is_file():
        return "pytest"
    if (cwd / "Cargo.toml").is_file():
        return "cargo test"
    if (cwd / "go.mod").is_file():
        return "go test ./..."
    return ""


def extract_signatures(file_path: Path, max_sigs: int = 8) -> list[str]:
    try:
        if not file_path.is_file() or file_path.stat().st_size > 256_000:
            return []
        text = file_path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return []
    sigs: list[str] = []
    for m in SIG_RE.finditer(text):
        line = re.sub(r"\s+", " ", m.group(0).strip())
        sigs.append(line)
        if len(sigs) >= max_sigs:
            break
    return sigs


def pack_context(brief: str, cwd: Path, max_chars: int = MAX_PACK_CHARS) -> str:
    if not cwd or not cwd.is_dir():
        return ""
    resolved_cwd = cwd.resolve()
    sections: list[str] = []

    test_cmd = detect_test_cmd(resolved_cwd)
    if test_cmd:
        sections.append(f"Test cmd: {test_cmd}")

    status = run_git(resolved_cwd, ["status", "-sb"])
    if status:
        lines = status.splitlines()[:6]
        sections.append("Git:\n" + "\n".join(lines))

    seen: set[Path] = set()
    sig_blocks: list[str] = []
    for m in PATH_TOKEN_RE.finditer(brief or ""):
        raw = m.group(0).replace("\\", "/")
        cand = (resolved_cwd / raw).resolve()
        if cand in seen or not cand.is_file():
            continue
        try:
            rel = cand.relative_to(resolved_cwd).as_posix()
        except ValueError:
            continue
        seen.add(cand)
        sigs = extract_signatures(cand)
        if sigs:
            sig_blocks.append(f"{rel}:\n  " + "\n  ".join(sigs))

    if sig_blocks:
        sections.append("Signatures:\n" + "\n".join(sig_blocks))

    body = "\n\n".join(sections).strip()
    if not body:
        return ""
    if len(body) > max_chars - 36:
        body = body[: max_chars - 48].rstrip() + "\n...(capped)"
    return f"<auto-context>\n{body}\n</auto-context>"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="sb_context_pack.py", description="shadibrain pre-spawn context packer")
    ap.add_argument("--brief", required=True)
    ap.add_argument("--cwd", default=".")
    ap.add_argument("--max-chars", type=int, default=MAX_PACK_CHARS)
    args = ap.parse_args(argv)
    out = pack_context(args.brief, Path(args.cwd), max_chars=args.max_chars)
    if out:
        print(out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
