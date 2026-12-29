#!/usr/bin/env python3
"""ShadiBrain Shared Python Hook Exec Helper (stdlib only, zero deps)."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from typing import Any


def run_node_script(script: Path, payload: dict[str, Any], timeout_s: float = 8.0) -> dict[str, Any]:
    """Execute a Node.js hook script with JSON stdin and parse JSON stdout."""
    try:
        r = subprocess.run(
            ["node", str(script)],
            input=json.dumps(payload),
            capture_output=True,
            text=True,
            timeout=timeout_s,
            errors="replace",
            check=False,
        )
        out = (r.stdout or "").strip()
        if out:
            try:
                parsed = json.loads(out)
                if isinstance(parsed, dict):
                    return parsed
            except ValueError as err:
                return {"ok": r.returncode == 0, "parseError": str(err), "stdout": out}
        return {"ok": r.returncode == 0, "returncode": r.returncode, "stderr": (r.stderr or "").strip()}
    except (OSError, subprocess.SubprocessError) as exc:
        return {"ok": False, "error": str(exc)}


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("usage: ts_exec.py <script.js>", file=sys.stderr)
        raise SystemExit(2)
    raw = sys.stdin.read().strip()
    data = json.loads(raw) if raw else {}
    res = run_node_script(Path(sys.argv[1]), data)
    print(json.dumps(res))
