#!/usr/bin/env python3
"""ShadiBrain Booster: Zero-Token Shadow Sandbox, Worktree Isolator & Syntax Runner.

Executes verification and patch-subset experiments inside an isolated temporary
git worktree at HEAD without mutating the caller's working directory.
Guaranteed worktree removal and temp-directory cleanup on failure or interrupt.
"""

from __future__ import annotations

import ast
import json
import py_compile
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, Self

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import sb_blast_radius as blast_radius


def run_cmd(
    cmd: list[str] | str,
    cwd: Path,
    timeout: float = 60.0,
    shell: bool = False,
) -> tuple[int, str, str]:
    """Run a subprocess safely with bounded timeout and UTF-8 replacement decoding."""
    try:
        r = subprocess.run(
            cmd,
            cwd=str(cwd),
            capture_output=True,
            text=True,
            timeout=timeout,
            shell=shell,
            errors="replace",
            check=False,
        )
        return r.returncode, r.stdout, r.stderr
    except subprocess.TimeoutExpired:
        return 124, "", "command timed out"
    except (OSError, subprocess.SubprocessError) as exc:
        return 1, "", str(exc)


def parse_unified_diff(diff_text: str) -> list[dict[str, Any]]:
    """Parse unified git diff text into per-hunk dictionaries suitable for patching."""
    hunks: list[dict[str, Any]] = []
    cur_file = ""
    cur_header: list[str] = []
    cur_hunk: dict[str, Any] | None = None
    new_line = 0

    for line in diff_text.splitlines():
        if line.startswith("diff --git "):
            if cur_hunk:
                hunks.append(cur_hunk)
                cur_hunk = None
            cur_header = [line]
            cur_file = ""
        elif line.startswith("+++ b/"):
            cur_file = line[6:].strip()
            cur_header.append(line)
        elif line.startswith(("--- ", "index ", "new file", "deleted file", "old mode", "new mode")):
            cur_header.append(line)
        elif line.startswith("@@ "):
            if cur_hunk:
                hunks.append(cur_hunk)
            m = re.search(r"\+(\d+)", line)
            new_line = int(m.group(1)) if m else 1
            cur_hunk = {
                "file": cur_file,
                "fileHeader": list(cur_header),
                "hunkHeader": line,
                "lines": [],
                "added": [],
                "removed": [],
            }
        elif cur_hunk is not None:
            cur_hunk["lines"].append(line)
            if line.startswith("+") and not line.startswith("+++"):
                cur_hunk["added"].append((new_line, line[1:]))
                new_line += 1
            elif line.startswith("-") and not line.startswith("---"):
                cur_hunk["removed"].append(line[1:])
            elif not line.startswith("\\"):
                new_line += 1

    if cur_hunk:
        hunks.append(cur_hunk)
    return hunks


def build_patch(hunks: list[dict[str, Any]]) -> str:
    """Reassemble a valid unified patch from an arbitrary subset of parsed hunks."""
    by_file: dict[str, list[dict[str, Any]]] = {}
    for h in hunks:
        by_file.setdefault(h["file"], []).append(h)
    parts: list[str] = []
    for fhunks in by_file.values():
        parts.extend(fhunks[0]["fileHeader"])
        for h in fhunks:
            parts.append(h["hunkHeader"])
            parts.extend(h["lines"])
    return "\n".join(parts) + "\n"


class IsolatedWorktree:
    """Context manager creating a detached temp git worktree with guaranteed cleanup."""

    def __init__(self, repo_root: Path, ref: str = "HEAD") -> None:
        self.repo_root = repo_root.resolve()
        self.ref = ref
        self.tmp_dir: Path | None = None
        self.wt_dir: Path | None = None
        self.cleaned: bool = False

    def __enter__(self) -> Self:
        self.tmp_dir = Path(tempfile.mkdtemp(prefix="shadibrain_sandbox_"))
        self.wt_dir = self.tmp_dir / "wt"
        rc, _, err = run_cmd(
            ["git", "worktree", "add", "--detach", str(self.wt_dir), self.ref],
            self.repo_root,
            timeout=15.0,
        )
        if rc != 0:
            self.cleanup()
            raise RuntimeError(f"git worktree add failed: {err.strip()}")
        return self

    def reset(self) -> None:
        if not self.wt_dir:
            return
        run_cmd(["git", "checkout", "--", "."], self.wt_dir, timeout=10.0)
        run_cmd(["git", "clean", "-fd"], self.wt_dir, timeout=10.0)

    def apply_hunks(self, subset: list[dict[str, Any]]) -> tuple[bool, str]:
        if not self.wt_dir or not self.tmp_dir:
            return False, "worktree not active"
        self.reset()
        if not subset:
            return True, ""
        patch_file = self.tmp_dir / "subset.patch"
        patch_file.write_text(build_patch(subset), encoding="utf-8", newline="\n")
        rc, _, err = run_cmd(
            ["git", "apply", "--recount", str(patch_file)],
            self.wt_dir,
            timeout=10.0,
        )
        return rc == 0, err.strip()

    def cleanup(self) -> None:
        if self.cleaned:
            return
        self.cleaned = True
        if self.wt_dir is not None:
            run_cmd(["git", "worktree", "remove", "--force", str(self.wt_dir)], self.repo_root, timeout=10.0)
            run_cmd(["git", "worktree", "prune"], self.repo_root, timeout=10.0)
        if self.tmp_dir is not None:
            shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def __exit__(self, exc_type: object, exc: object, tb: object) -> None:
        self.cleanup()


def check_syntax_files(cwd: Path, files: list[str]) -> list[dict[str, str]]:
    """Run zero-token syntax validation across modified Python, JSON, and JS files."""
    errors: list[dict[str, str]] = []
    node_bin = shutil.which("node")
    for rel in files:
        p = (cwd / rel).resolve()
        if not p.is_file():
            continue
        suf = p.suffix.lower()
        if suf == ".py":
            try:
                ast.parse(p.read_text(encoding="utf-8", errors="ignore"), filename=str(p))
                py_compile.compile(str(p), doraise=True)
            except (SyntaxError, py_compile.PyCompileError, OSError, ValueError) as exc:
                errors.append({"file": rel, "error": str(exc)[:200]})
        elif suf == ".json":
            try:
                json.loads(p.read_text(encoding="utf-8-sig"))
            except (json.JSONDecodeError, OSError, ValueError) as exc:
                errors.append({"file": rel, "error": str(exc)[:200]})
        elif suf in (".js", ".mjs", ".cjs") and node_bin:
            rc, _, err = run_cmd([node_bin, "--check", str(p)], cwd, timeout=5.0)
            if rc != 0:
                errors.append({"file": rel, "error": err.strip()[:200]})
    return errors


def infer_minimal_test_cmd(impacted_tests: list[str]) -> list[str] | None:
    """Derive a minimal test runner argv list for impacted Python or Node test files."""
    py_tests = [t for t in impacted_tests if t.endswith(".py")]
    js_tests = [t for t in impacted_tests if re.search(r"\.(?:test|spec)\.[cm]?js$", t, re.IGNORECASE)]
    if py_tests:
        return [sys.executable, "-m", "unittest", *py_tests[:8]]
    if js_tests and shutil.which("node"):
        return ["node", "--test", *js_tests[:8]]
    return None


def _get_git_diff(cwd: Path) -> str:
    rc, diff_out, _ = run_cmd(["git", "diff", "HEAD"], cwd, timeout=10.0)
    if rc != 0:
        _, diff_out, _ = run_cmd(["git", "diff"], cwd, timeout=10.0)
    return diff_out


def format_cmd_display(cmd: list[str] | str | None) -> str:
    if not cmd:
        return ""
    if isinstance(cmd, str):
        return cmd
    return " ".join(shlex.quote(part) for part in cmd)


def compute_blast_targets(cwd: Path) -> dict[str, Any]:
    res = blast_radius.compute_blast(cwd, [])
    minimal_argv = infer_minimal_test_cmd(res["impactedTests"])
    return {
        "targets": res["targets"],
        "impactedTests": res["impactedTests"],
        "minimalTestArgv": minimal_argv,
        "minimalTestCmd": format_cmd_display(minimal_argv),
    }
