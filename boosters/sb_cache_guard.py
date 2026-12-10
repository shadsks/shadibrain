#!/usr/bin/env python3
"""ShadiBrain Booster: Prompt-Cache Prefix Protector (0 tokens).

Runs SessionStart hooks twice back-to-back and verifies byte-for-byte determinism.
Any non-deterministic drift (timestamps, random IDs, volatile counts) breaks Anthropic/LLM
prompt-cache prefix matching and multiplies input token costs.
"""

from __future__ import annotations

import argparse
import difflib
import json
import subprocess
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent


def run_hook_twice(cmd: list[str], cwd: Path | None = None) -> dict[str, Any]:
    r1 = subprocess.run(cmd, input="{}", text=True, capture_output=True, cwd=str(cwd) if cwd else None, timeout=10, check=False)
    r2 = subprocess.run(cmd, input="{}", text=True, capture_output=True, cwd=str(cwd) if cwd else None, timeout=10, check=False)
    stable = (r1.stdout == r2.stdout) and (r1.returncode == 0) and (r2.returncode == 0)
    diff_lines: list[str] = []
    if not stable:
        diff_lines = list(
            difflib.unified_diff(r1.stdout.splitlines(), r2.stdout.splitlines(), fromfile="run1", tofile="run2", n=1)
        )[:12]
    return {
        "cmd": " ".join(cmd),
        "stable": stable,
        "chars": len(r1.stdout),
        "exitCodes": [r1.returncode, r2.returncode],
        "diff": diff_lines,
    }


def audit_prefix_stability(extra_hooks: list[list[str]] | None = None) -> dict[str, Any]:
    checks: list[tuple[str, list[str]]] = [
        ("skill-router", ["node", str(REPO_ROOT / "src" / "core" / "skill-router.js"), "SessionStart"]),
        ("ledger-inject", ["node", str(REPO_ROOT / "src" / "memory" / "ledger.js"), "inject"]),
    ]
    for i, cmd in enumerate(extra_hooks or []):
        checks.append((f"custom-{i + 1}", cmd))

    results: dict[str, Any] = {}
    all_stable = True
    for label, cmd in checks:
        try:
            res = run_hook_twice(cmd)
        except (OSError, subprocess.SubprocessError) as exc:
            res = {"cmd": " ".join(cmd), "stable": False, "error": str(exc)}
        results[label] = res
        if not res.get("stable"):
            all_stable = False

    return {"allStable": all_stable, "hooks": results}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="sb_cache_guard.py", description="ShadiBrain prompt-cache prefix protector")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("audit", help="Verify SessionStart hooks are byte-for-byte deterministic")
    args = ap.parse_args(argv)

    if args.cmd == "audit":
        res = audit_prefix_stability()
        print(json.dumps(res, indent=2))
        return 0 if res["allStable"] else 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
