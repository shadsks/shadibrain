#!/usr/bin/env python3
"""ShadiBrain Booster: Zero-Token Prompt-to-Skill Dynamic Matcher.

Matches a user or subagent prompt against installed skill descriptions using
lightweight token overlap + keyword scoring (0 LLM tokens, <15ms) so SubagentStart
injects only the relevant 2-4 skills instead of a massive flat routing table.
"""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path
from typing import Any

from _paths import claude_dir

WORD_RE = re.compile(r"[a-z0-9][a-z0-9_-]{2,}", re.IGNORECASE)
BUILTIN_SKILLS: list[dict[str, str]] = [
    {"name": "bash-guard", "desc": "shell command firewall destructive rm force push sql docker kubectl"},
    {"name": "blast-radius", "desc": "ast reverse dependency caller impact test slicer git co-change"},
    {"name": "context-pack", "desc": "pre-spawn context packing signatures git status test runner"},
    {"name": "contract-oracle", "desc": "api schema type contract breaking drift python typescript json"},
    {"name": "hybrid-memory", "desc": "bm25 vector rrf markdown obsidian vault adr decision search"},
    {"name": "loop-breaker", "desc": "retry error loop circuit breaker thrashing stuck failure"},
    {"name": "design-unslop", "desc": "ui frontend css html tsx svg typography palette anti-slop"},
]


def load_skills(skills_root: Path | None = None) -> list[dict[str, str]]:
    items = list(BUILTIN_SKILLS)
    root = skills_root or (claude_dir() / "skills")
    if root.is_dir():
        for entry in sorted(root.iterdir()):
            skill_md = entry / "SKILL.md"
            if entry.is_dir() and skill_md.is_file():
                try:
                    head = skill_md.read_text(encoding="utf-8", errors="ignore")[:800]
                except OSError:
                    continue
                fm = re.search(r"^---\r?\n([\s\S]*?)\r?\n---", head)
                desc = ""
                if fm:
                    m = re.search(r"^description:\s*(.+)$", fm.group(1), re.MULTILINE)
                    if m:
                        desc = m.group(1).strip()
                items.append({"name": entry.name, "desc": desc or head[:200]})
    return items


def match_skills(prompt: str, skills: list[dict[str, str]], top_k: int = 4) -> list[dict[str, Any]]:
    ptoks = {w.lower() for w in WORD_RE.findall(prompt or "")}
    if not ptoks:
        return []
    scored: list[dict[str, Any]] = []
    for sk in skills:
        stoks = {w.lower() for w in WORD_RE.findall(f"{sk['name']} {sk['desc']}")}
        overlap = ptoks & stoks
        if overlap:
            score = len(overlap) + (1.5 if sk["name"].lower() in ptoks else 0.0)
            scored.append({"name": sk["name"], "score": round(score, 2), "desc": sk["desc"][:140]})
    scored.sort(key=lambda x: (-x["score"], x["name"]))
    return scored[:top_k]


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="sb_skill_match.py", description="ShadiBrain dynamic skill matcher")
    ap.add_argument("--prompt", required=True)
    ap.add_argument("--cwd", default=".")
    ap.add_argument("--top", type=int, default=4)
    ap.add_argument("--worker", action="store_true")
    ap.add_argument("--json", action="store_true", dest="as_json")
    args = ap.parse_args(argv)

    hits = match_skills(args.prompt, load_skills(), top_k=args.top)
    if args.as_json:
        print(json.dumps(hits, indent=2))
    elif args.worker:
        if hits:
            lines = ["# ShadiBrain Matched Capabilities"] + [f"- {h['name']}: {h['desc']}" for h in hits]
            print("\n".join(lines))
    else:
        for h in hits:
            print(f"[{h['score']}] {h['name']} - {h['desc']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
