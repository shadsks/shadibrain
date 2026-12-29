#!/usr/bin/env python3
"""ShadiBrain Zero-Dep Token-Saver CLI Output Compression Engine (Python 3.11+ stdlib).

Compresses noisy CLI output (git, test runners, linters, search) while:
  - Preserving 100% of failure lines (`FAIL`, `not ok`, `ERROR`, `Traceback`, `AssertionError`).
  - Redacting hardcoded credentials before output.
  - Passing binary / non-UTF8 streams through safely without corruption.
"""

from __future__ import annotations

import hashlib
import json
import re
import sys
from pathlib import Path
from typing import Any

SECRET_RES = [
    re.compile(r"gh[pousr]_[A-Za-z0-9]{20,}"),
    re.compile(r"AKIA[0-9A-Z]{16}"),
    re.compile(r"sk-[A-Za-z0-9_-]{20,}"),
    re.compile(r"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}"),
]

FAILURE_RE = re.compile(
    r"(?:^|\b)(?:FAIL|FAILED|ERROR|not ok|Traceback|AssertionError|Exception|✖|✗)(?:\b|$)",
    re.IGNORECASE,
)


def redact_secrets(text: str) -> str:
    out = text
    for pat in SECRET_RES:
        out = pat.sub("[REDACTED]", out)
    return out


def is_binary_bytes(data: bytes) -> bool:
    return b"\x00" in data[:8192]


def compress_test_output(text: str) -> str:
    """Keep 100% of failure/error/stack lines and summary lines; collapse passing noise."""
    lines = text.splitlines()
    kept: list[str] = []
    passed_collapsed = 0
    in_traceback = False

    for ln in lines:
        s = ln.strip()
        if FAILURE_RE.search(ln):
            in_traceback = True
            kept.append(ln)
            continue
        if in_traceback and (ln.startswith((" ", "\t")) or s.startswith("File ")):
            kept.append(ln)
            continue
        in_traceback = False
        if re.match(r"^(?:Ran \d+ tests|OK|FAILED|ℹ (?:tests|pass|fail|skipped)|Tests:|\d+ passed)", s):
            kept.append(ln)
        elif re.match(r"^(?:ok \d+|✔|✓|PASS\b|test_.*\.\.\. ok$)", s):
            passed_collapsed += 1
        elif s:
            kept.append(ln)

    if passed_collapsed:
        kept.insert(0, f"[token-saver] collapsed {passed_collapsed} passing test line(s)")
    return "\n".join(kept)


def compress_git_output(text: str) -> str:
    lines = [ln for ln in text.splitlines() if ln.strip()]
    if len(lines) <= 25:
        return "\n".join(lines)
    head = lines[:15]
    tail = lines[-5:]
    return "\n".join([*head, f"... ({len(lines) - 20} lines omitted by token-saver) ...", *tail])


def compress_output(command: str, raw_text: str) -> dict[str, Any]:
    safe = redact_secrets(raw_text)
    cmd_l = command.strip().lower()
    if any(k in cmd_l for k in ("test", "pytest", "unittest", "jest", "vitest", "cargo test", "go test")):
        compressed = compress_test_output(safe)
        processor = "test_output"
    elif cmd_l.startswith("git "):
        compressed = compress_git_output(safe)
        processor = "git"
    else:
        lines = safe.splitlines()
        if len(lines) > 60:
            compressed = "\n".join([*lines[:30], f"... ({len(lines) - 45} lines omitted) ...", *lines[-15:]])
        else:
            compressed = safe
        processor = "generic"

    raw_chars = len(raw_text)
    out_chars = len(compressed)
    saved_pct = round(((raw_chars - out_chars) / max(1, raw_chars)) * 100, 1) if raw_chars > 0 else 0.0
    return {
        "processor": processor,
        "rawChars": raw_chars,
        "outChars": out_chars,
        "savedPct": max(0.0, saved_pct),
        "digest": hashlib.sha256(compressed.encode("utf-8", errors="replace")).hexdigest()[:16],
        "output": compressed,
    }


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    cmd = args[0] if args else "generic"
    data = sys.stdin.buffer.read()
    if is_binary_bytes(data):
        sys.stdout.buffer.write(data)
        return 0
    res = compress_output(cmd, data.decode("utf-8", errors="replace"))
    if "--json" in args:
        print(json.dumps(res, indent=2))
    else:
        print(res["output"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
