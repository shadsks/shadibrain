#!/usr/bin/env python3
"""ShadiBrain Booster: Zero-Token Shadow Sandbox, Worktree Isolator & Syntax Runner.

Executes verification and patch-subset experiments inside an isolated temporary
git worktree at HEAD without mutating the caller's working directory.
Guaranteed worktree removal and temp-directory cleanup on failure or interrupt.
"""

from __future__ import annotations

import argparse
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
import sb_git_precommit as git_precommit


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


def scan_diff_slop(diff_text: str) -> dict[str, Any]:
    """Scan unified diff text for anti-slop regressions and leaked secrets."""
    findings = git_precommit.scan_diff_secrets_and_slop(diff_text)
    for h in parse_unified_diff(diff_text):
        fpath = h["file"]
        for lineno, content in h["added"]:
            if "\u2014" in content:
                findings.append({
                    "category": "slop",
                    "severity": "low",
                    "file": fpath,
                    "line": lineno,
                    "rule": "em_dash",
                    "detail": "literal U+2014 em-dash added",
                })
    blocking = [f for f in findings if f["severity"] in ("critical", "high")]
    return {
        "verdict": "fail" if blocking else "pass",
        "blockingCount": len(blocking),
        "totalFindings": len(findings),
        "findings": findings,
    }


def run_preflight(
    cwd: Path,
    run_tests: bool = True,
    isolated: bool = False,
    diff_text: str | None = None,
) -> dict[str, Any]:
    """Run slop scan + syntax check + minimal impacted test slice."""
    cwd_res = cwd.resolve()
    raw_diff = _get_git_diff(cwd_res) if diff_text is None else diff_text
    slop = scan_diff_slop(raw_diff)
    blast = compute_blast_targets(cwd_res)
    syntax_errs = check_syntax_files(cwd_res, blast["targets"])

    test_result: dict[str, Any] = {
        "ran": False,
        "isolated": isolated,
        "cmd": blast["minimalTestCmd"],
    }
    minimal_argv = blast["minimalTestArgv"]

    if run_tests and minimal_argv and not syntax_errs:
        if isolated:
            hunks = parse_unified_diff(raw_diff)
            try:
                with IsolatedWorktree(cwd_res) as wt:
                    ok_apply, apply_err = wt.apply_hunks(hunks)
                    if not ok_apply:
                        test_result = {
                            "ran": False,
                            "isolated": True,
                            "cmd": blast["minimalTestCmd"],
                            "ok": False,
                            "error": f"patch apply failed: {apply_err}",
                        }
                    else:
                        assert wt.wt_dir is not None
                        trc, tout, terr = run_cmd(minimal_argv, wt.wt_dir, timeout=90.0, shell=False)
                        tail = "\n".join((tout + "\n" + terr).strip().splitlines()[-25:])
                        test_result = {
                            "ran": True,
                            "isolated": True,
                            "cmd": blast["minimalTestCmd"],
                            "returncode": trc,
                            "ok": trc == 0,
                            "tail": tail,
                        }
            except RuntimeError as exc:
                test_result = {
                    "ran": False,
                    "isolated": True,
                    "cmd": blast["minimalTestCmd"],
                    "ok": False,
                    "error": str(exc),
                }
        else:
            trc, tout, terr = run_cmd(minimal_argv, cwd_res, timeout=90.0, shell=False)
            tail = "\n".join((tout + "\n" + terr).strip().splitlines()[-25:])
            test_result = {
                "ran": True,
                "isolated": False,
                "cmd": blast["minimalTestCmd"],
                "returncode": trc,
                "ok": trc == 0,
                "tail": tail,
            }

    tests_ok = (not test_result.get("ran") and "error" not in test_result) or bool(test_result.get("ok"))
    ok = slop["verdict"] == "pass" and not syntax_errs and tests_ok
    return {
        "verdict": "pass" if ok else "fail",
        "slop": slop,
        "syntaxErrors": syntax_errs,
        "tests": test_result,
        "targets": blast["targets"],
    }


def bisect_hunks(cwd: Path, test_cmd: str, diff_text: str | None = None) -> dict[str, Any]:
    """Binary-search dirty diff hunks in an isolated temp worktree to find the failing hunk."""
    cwd_res = cwd.resolve()
    raw_diff = _get_git_diff(cwd_res) if diff_text is None else diff_text
    if not raw_diff.strip():
        return {"ok": False, "reason": "no dirty diff against HEAD"}

    hunks = parse_unified_diff(raw_diff)
    if not hunks:
        return {"ok": False, "reason": "no hunks parsed"}

    try:
        with IsolatedWorktree(cwd_res) as wt:
            assert wt.wt_dir is not None

            def _test_subset(subset: list[dict[str, Any]]) -> bool:
                applied, _ = wt.apply_hunks(subset)
                if not applied:
                    return True
                trc, _, _ = run_cmd(test_cmd, wt.wt_dir, timeout=60.0, shell=True)
                return trc == 0

            if not _test_subset([]):
                return {"ok": False, "reason": "command already fails on clean HEAD"}
            if _test_subset(hunks):
                return {"ok": False, "reason": "command passes with all hunks applied"}

            lo, hi = 0, len(hunks) - 1
            runs = 2
            while lo < hi:
                mid = (lo + hi) // 2
                runs += 1
                if _test_subset(hunks[: mid + 1]):
                    lo = mid + 1
                else:
                    hi = mid

            culprit = hunks[lo]
            return {
                "ok": True,
                "totalHunks": len(hunks),
                "bisectRuns": runs,
                "culpritIndex": lo,
                "culpritFile": culprit["file"],
                "culpritHeader": culprit["hunkHeader"],
                "culpritLines": culprit["lines"][:30],
            }
    except RuntimeError as exc:
        return {"ok": False, "reason": str(exc)}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="ShadiBrain Zero-Token Shadow Sandbox, Anti-Slop & Auto-Bisect")
    sub = ap.add_subparsers(dest="subcmd", required=True)

    p_slop = sub.add_parser("slop", help="Run zero-token anti-slop scan on git diff")
    p_slop.add_argument("--cwd", default=".")
    p_slop.add_argument("--diff-file", default="")
    p_slop.add_argument("--json", action="store_true")

    p_pre = sub.add_parser("preflight", help="Run slop + syntax + minimal impacted tests")
    p_pre.add_argument("--cwd", default=".")
    p_pre.add_argument("--no-tests", action="store_true")
    p_pre.add_argument("--isolated", action="store_true", help="Run tests inside a detached temp git worktree")
    p_pre.add_argument("--json", action="store_true")

    p_bi = sub.add_parser("bisect", help="Binary-search dirty diff hunks to isolate failing change")
    p_bi.add_argument("--cwd", default=".")
    p_bi.add_argument("--cmd", dest="test_cmd", required=True, help="Test command that passes on HEAD and fails on dirty tree")
    p_bi.add_argument("--json", action="store_true")

    args = ap.parse_args(argv)
    cwd = Path(args.cwd).resolve()

    if args.subcmd == "slop":
        raw = Path(args.diff_file).read_text(encoding="utf-8", errors="replace") if args.diff_file else _get_git_diff(cwd)
        res = scan_diff_slop(raw)
        if args.json:
            print(json.dumps(res, indent=2))
        else:
            print(f"VERDICT: {res['verdict']} ({res['blockingCount']} blocking, {res['totalFindings']} total)")
            for f in res["findings"][:20]:
                print(f"  [{f['severity']}] {f['file']}:{f['line']} {f['rule']}: {f['detail']}")
        return 0 if res["verdict"] == "pass" else 1

    if args.subcmd == "preflight":
        res = run_preflight(cwd, run_tests=not args.no_tests, isolated=args.isolated)
        if args.json:
            print(json.dumps(res, indent=2))
        else:
            print(f"VERDICT: {res['verdict']}")
            if res["slop"]["findings"]:
                print(f"  slop findings: {res['slop']['totalFindings']} ({res['slop']['blockingCount']} blocking)")
            for se in res["syntaxErrors"]:
                print(f"  syntax error: {se['file']}: {se['error']}")
            if res["tests"].get("ran"):
                print(f"  tests ({res['tests']['cmd']}): {'PASS' if res['tests']['ok'] else 'FAIL'}")
        return 0 if res["verdict"] == "pass" else 1

    if args.subcmd == "bisect":
        res = bisect_hunks(cwd, args.test_cmd)
        if args.json:
            print(json.dumps(res, indent=2))
        else:
            if not res.get("ok"):
                print(f"Bisect skipped: {res.get('reason')}")
            else:
                print(
                    f"Isolated culprit hunk #{res['culpritIndex']} in {res['culpritFile']} "
                    f"({res['bisectRuns']} runs / {res['totalHunks']} hunks)"
                )
                print(res["culpritHeader"])
                for ln in res["culpritLines"]:
                    print("  " + ln)
        return 0 if res.get("ok") else 1

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
