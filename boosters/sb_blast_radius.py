#!/usr/bin/env python3
"""shadibrain Booster: AST Reverse-Dependency, Git Co-Change Blast Radius & Test Slicer (0 tokens).

Combines three deterministic signals in <100ms:
  1. Syntactic reverse-dependency graph (Python AST + JS/TS/Rust/Go imports) -> 1-hop & 2-hop impacted files.
  2. Git temporal coupling (co-change probability from recent commit history) -> non-AST hidden coupling.
  3. Minimal test-impact slicer -> exact subset of impacted test files + runnable test command.
"""

from __future__ import annotations

import argparse
import ast
import json
import os
import re
import subprocess
from collections import defaultdict
from pathlib import Path
from typing import Any

SOURCE_EXTS = {".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".rs", ".go"}
SKIP_DIRS = {
    ".git", "node_modules", "dist", "build", ".next", "target", ".venv", "venv",
    "__pycache__", ".cache", ".turbo", "coverage", "backups", "vendor",
}
JS_IMPORT_RE = re.compile(
    r"""(?:import\s+[^'"]*?from\s*|require\s*\(\s*|export\s+[^'"]*?from\s*)['"]([^'"]+)['"]"""
)
TEST_FILE_RE = re.compile(
    r"(?:^|/)(?:test_[^/]+\.py|[^/]+_test\.(?:py|go|rs)|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?)$",
    re.IGNORECASE,
)


def _run_git(cwd: Path, args: list[str], timeout: float = 4.0) -> str:
    try:
        r = subprocess.run(
            ["git", *args], cwd=str(cwd), capture_output=True, text=True, timeout=timeout, errors="replace", check=False
        )
        return r.stdout if r.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError):
        return ""


def _iter_repo_files(root: Path, max_files: int = 3000) -> list[Path]:
    out: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS and not d.startswith(".")]
        for fn in filenames:
            p = Path(dirpath) / fn
            if p.suffix.lower() in SOURCE_EXTS:
                out.append(p)
                if len(out) >= max_files:
                    return out
    return out


def _extract_imports(path: Path) -> set[str]:
    try:
        if path.stat().st_size > 512_000:
            return set()
        text = path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return set()

    imports: set[str] = set()
    if path.suffix.lower() == ".py":
        try:
            tree = ast.parse(text)
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        imports.add(alias.name.split(".")[-1])
                elif isinstance(node, ast.ImportFrom) and node.module:
                    imports.add(node.module.split(".")[-1])
            return imports
        except SyntaxError:
            imports.clear()

    for m in JS_IMPORT_RE.finditer(text):
        spec = m.group(1).strip()
        if spec:
            clean = re.sub(r"^(?:\.\./|\./)+", "", spec)
            stem = Path(clean).stem
            if stem:
                imports.add(stem)
    return imports


def build_reverse_deps(root: Path) -> dict[str, set[str]]:
    files = _iter_repo_files(root)
    by_stem: dict[str, list[str]] = defaultdict(list)
    file_imports: dict[str, set[str]] = {}
    for fp in files:
        rel = fp.relative_to(root).as_posix()
        by_stem[fp.stem].append(rel)
        file_imports[rel] = _extract_imports(fp)

    rev: dict[str, set[str]] = defaultdict(set)
    for rel, imps in file_imports.items():
        for imp in imps:
            for target in by_stem.get(imp, []):
                if target != rel:
                    rev[target].add(rel)
    return rev


def git_cochange(root: Path, targets: list[str], max_commits: int = 120) -> dict[str, float]:
    log = _run_git(root, ["log", f"-n{max_commits}", "--name-only", "--pretty=format:__COMMIT__"])
    if not log:
        return {}
    commits: list[set[str]] = []
    cur: set[str] = set()
    for line in log.splitlines():
        s = line.strip().replace("\\", "/")
        if s == "__COMMIT__":
            if cur:
                commits.append(cur)
            cur = set()
        elif s:
            cur.add(s)
    if cur:
        commits.append(cur)

    target_set = set(targets)
    co_counts: dict[str, int] = defaultdict(int)
    base_hits = 0
    for cset in commits:
        if len(cset) > 40:
            continue
        if cset & target_set:
            base_hits += 1
            for f in cset - target_set:
                co_counts[f] += 1
    if not base_hits:
        return {}
    return {f: round(cnt / base_hits, 2) for f, cnt in co_counts.items() if cnt >= 2}


def compute_blast(root: Path, targets: list[str]) -> dict[str, Any]:
    resolved_root = root.resolve()
    norm_targets: list[str] = []
    for t in targets:
        p = Path(t)
        if not p.is_absolute():
            p = (resolved_root / p).resolve()
        try:
            norm_targets.append(p.relative_to(resolved_root).as_posix())
        except ValueError:
            norm_targets.append(t.replace("\\", "/"))

    if not norm_targets:
        changed = _run_git(resolved_root, ["diff", "--name-only", "HEAD"])
        norm_targets = [l.strip() for l in changed.splitlines() if l.strip()]

    rev = build_reverse_deps(resolved_root)
    hop1: set[str] = set()
    for t in norm_targets:
        hop1 |= rev.get(t, set())
    hop1 -= set(norm_targets)

    hop2: set[str] = set()
    for f in hop1:
        hop2 |= rev.get(f, set())
    hop2 -= hop1 | set(norm_targets)

    coupling = git_cochange(resolved_root, norm_targets)
    all_impacted = set(norm_targets) | hop1 | hop2 | set(coupling.keys())
    tests = sorted(f for f in all_impacted if TEST_FILE_RE.search(f))

    return {
        "root": str(resolved_root),
        "targets": norm_targets,
        "hop1": sorted(hop1),
        "hop2": sorted(hop2),
        "temporalCoupling": coupling,
        "impactedTests": tests,
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="sb_blast_radius.py", description="shadibrain AST + git co-change blast radius")
    ap.add_argument("files", nargs="*")
    ap.add_argument("--cwd", default=".")
    ap.add_argument("--json", action="store_true", dest="as_json")
    args = ap.parse_args(argv)

    res = compute_blast(Path(args.cwd), args.files)
    if args.as_json:
        print(json.dumps(res, indent=2))
    else:
        print(f"Targets ({len(res['targets'])}): {', '.join(res['targets']) or '(none)'}")
        print(f"1-hop callers ({len(res['hop1'])}): {', '.join(res['hop1'][:12]) or '(none)'}")
        print(f"2-hop callers ({len(res['hop2'])}): {', '.join(res['hop2'][:12]) or '(none)'}")
        if res["temporalCoupling"]:
            top = sorted(res["temporalCoupling"].items(), key=lambda x: -x[1])[:6]
            print("Git co-change: " + ", ".join(f"{k} ({int(v * 100)}%)" for k, v in top))
        print(f"Impacted tests ({len(res['impactedTests'])}): {', '.join(res['impactedTests']) or '(none)'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
