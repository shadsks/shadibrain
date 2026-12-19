#!/usr/bin/env python3
"""ShadiBrain Booster: Deterministic Offline Session-Trace Replay Bench (0 tokens).

Replays historical session prompts or JSONL transcripts through ShadiBrain's
local dynamic skill matcher (`sb_skill_match.py`) and audits skill-listing
frontmatter sizes at 0 API cost:
  1. Skill-listing footprint audit: scans `skills/*/SKILL.md` frontmatter
     (`name`, `description`, `when_to_use`) and flags entries above 1,536 chars.
  2. Deterministic trace replay: compares dynamic per-prompt routing size vs
     static router injection, recording exact char savings, match coverage, and
     a SHA-256 `inputDigest` for byte-identical repeatability.
  3. Baseline comparator: diffs two replay JSON snapshots to catch coverage
     drops or routing regressions before committing prompt/skill changes.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import sb_cache_guard as cache_guard
import sb_skill_match as skill_match
from _paths import claude_dir, shadibrain_home

SKILL_DESC_CAP = 1536
DEFAULT_STATIC_ROUTER_CHARS = 8525
FM_RE = re.compile(r"^---\r?\n([\s\S]*?)\r?\n---")

BUILTIN_PROMPTS: tuple[str, ...] = (
    "audit bash firewall destructive rm and force push checks",
    "compute ast reverse dependency blast radius and impacted test slicer",
    "pack pre-spawn context signatures git status and test runner",
    "check api schema type contract breaking drift across python and typescript",
    "search bm25 vector rrf markdown obsidian vault adr decisions",
    "diagnose retry error loop circuit breaker thrashing failure",
)


def measure_skill_listings(skills_root: Path | None = None) -> dict[str, Any]:
    """Measure exact frontmatter char footprint of all installed SKILL.md files."""
    root = skills_root.resolve() if skills_root else (claude_dir() / "skills")
    entries: list[dict[str, Any]] = []
    if root.is_dir():
        for skill_md in sorted(root.glob("*/SKILL.md"), key=lambda p: p.parent.name):
            try:
                text = skill_md.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            fm = FM_RE.match(text)
            desc = ""
            wtu = ""
            name = skill_md.parent.name
            if fm:
                for ln in fm.group(1).splitlines():
                    if ln.startswith("name:"):
                        name = ln.split(":", 1)[1].strip().strip("\"'")
                    elif ln.startswith("description:"):
                        desc = ln.split(":", 1)[1].strip().strip("\"'")
                    elif ln.startswith("when_to_use:"):
                        wtu = ln.split(":", 1)[1].strip().strip("\"'")
            chars = len(name) + len(desc) + len(wtu)
            entries.append({
                "skill": name,
                "chars": chars,
                "overCap": chars > SKILL_DESC_CAP,
                "relPath": f"{skill_md.parent.name}/SKILL.md",
            })

    entries.sort(key=lambda e: (-e["chars"], e["skill"]))
    total_chars = sum(e["chars"] for e in entries)
    return {
        "skillCount": len(entries),
        "totalListingChars": total_chars,
        "estListingTokens": total_chars // 4,
        "overCapCount": sum(1 for e in entries if e["overCap"]),
        "heaviest": entries[:10],
    }


def _extract_prompt_from_record(obj: dict[str, Any]) -> str:
    direct = obj.get("prompt") or obj.get("text")
    if isinstance(direct, str) and direct.strip():
        return direct.strip()
    msg = obj.get("message") if isinstance(obj.get("message"), dict) else obj
    role = str(msg.get("role") or obj.get("type") or "").lower()
    if role != "user":
        return ""
    content = msg.get("content")
    if isinstance(content, str) and content.strip():
        return content.strip()
    if isinstance(content, list):
        parts: list[str] = []
        for blk in content:
            if isinstance(blk, dict) and blk.get("type") == "text" and isinstance(blk.get("text"), str):
                parts.append(blk["text"].strip())
            elif isinstance(blk, str) and blk.strip():
                parts.append(blk.strip())
        return " ".join(p for p in parts if p).strip()
    return ""


def _read_prompts_from_file(path: Path, limit: int) -> list[str]:
    prompts: list[str] = []
    try:
        lines = path.read_text(encoding="utf-8", errors="ignore").splitlines()
    except OSError:
        return prompts
    for raw in lines:
        ln = raw.strip()
        if not ln:
            continue
        if ln.startswith("{"):
            try:
                obj = json.loads(ln)
            except ValueError:
                continue
            if not isinstance(obj, dict):
                continue
            p = _extract_prompt_from_record(obj)
            if len(p) >= 6 and not p.startswith("<task-notification>"):
                prompts.append(re.sub(r"\s+", " ", p)[:400])
        else:
            prompts.append(re.sub(r"\s+", " ", ln)[:400])
        if len(prompts) >= limit:
            break
    return prompts


def collect_prompts(
    limit: int = 80,
    prompts_file: Path | None = None,
    traces_dir: Path | None = None,
) -> list[str]:
    """Collect prompts deterministically from a trace file, directory, or fallback corpus."""
    cap = max(1, int(limit))
    if prompts_file and prompts_file.is_file():
        found = _read_prompts_from_file(prompts_file, cap)
        if found:
            return found[:cap]

    prompts: list[str] = []
    search_dir = traces_dir.resolve() if traces_dir else (shadibrain_home() / "sessions")
    if search_dir.is_dir():
        for jf in sorted(search_dir.rglob("*.jsonl"), key=lambda p: p.as_posix()):
            prompts.extend(_read_prompts_from_file(jf, cap - len(prompts)))
            if len(prompts) >= cap:
                return prompts[:cap]

    if not prompts:
        return list(BUILTIN_PROMPTS)[:cap]
    return prompts[:cap]


def render_matched_block(hits: list[dict[str, Any]]) -> str:
    if not hits:
        return ""
    lines = ["# shadibrain Matched Capabilities"] + [f"- {h['name']}: {h['desc']}" for h in hits]
    return "\n".join(lines)


def _compute_input_digest(prompts: list[str], skills: list[dict[str, str]]) -> str:
    payload = json.dumps({"prompts": prompts, "skills": skills}, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


def run_replay_bench(
    prompts_file: Path | None = None,
    limit: int = 80,
    run_cache_audit: bool = False,
    router_path: Path | None = None,
    skills_root: Path | None = None,
    traces_dir: Path | None = None,
    top_k: int = 4,
) -> dict[str, Any]:
    """Replay prompts deterministically through dynamic skill matching."""
    rpath = router_path.resolve() if router_path else (shadibrain_home() / "SKILL-ROUTER.md")
    static_chars = rpath.stat().st_size if rpath.is_file() else DEFAULT_STATIC_ROUTER_CHARS
    prompts = collect_prompts(limit=limit, prompts_file=prompts_file, traces_dir=traces_dir)
    skills = skill_match.load_skills(skills_root=skills_root)

    per_prompt: list[dict[str, Any]] = []
    dyn_chars_list: list[int] = []
    matched_count = 0

    for prompt in prompts:
        hits = skill_match.match_skills(prompt, skills, top_k=top_k)
        rendered = render_matched_block(hits)
        dchars = len(rendered)
        if hits:
            matched_count += 1
        dyn_chars_list.append(dchars)
        per_prompt.append({
            "promptHash": hashlib.sha256(prompt.encode("utf-8")).hexdigest()[:12],
            "matchedSkills": [h["name"] for h in hits],
            "dynamicChars": dchars,
            "savedChars": max(0, static_chars - dchars),
        })

    avg_dyn = round(sum(dyn_chars_list) / max(1, len(dyn_chars_list)), 1)
    avg_saved = round(max(0.0, static_chars - avg_dyn), 1)
    savings_pct = round((avg_saved / max(1, static_chars)) * 100.0, 1)
    coverage_pct = round((matched_count / max(1, len(prompts))) * 100.0, 1)

    listings = measure_skill_listings(skills_root=skills_root)
    cache_res = cache_guard.audit_prefix_stability() if run_cache_audit else {"skipped": True}

    return {
        "inputDigest": _compute_input_digest(prompts, skills),
        "promptsReplayed": len(prompts),
        "skillsLoaded": len(skills),
        "staticRouterChars": static_chars,
        "avgDynamicChars": avg_dyn,
        "avgSavedCharsPerSpawn": avg_saved,
        "routerSavingsPct": savings_pct,
        "promptMatchCoveragePct": coverage_pct,
        "perPrompt": per_prompt,
        "skillListings": listings,
        "cacheAudit": cache_res,
    }


def compare_replays(
    baseline: dict[str, Any],
    candidate: dict[str, Any],
    *,
    max_char_growth: float = 120.0,
) -> dict[str, Any]:
    """Compare candidate replay results against a saved baseline snapshot."""
    base_cov = float(baseline.get("promptMatchCoveragePct") or 0.0)
    cand_cov = float(candidate.get("promptMatchCoveragePct") or 0.0)
    base_dyn = float(baseline.get("avgDynamicChars") or 0.0)
    cand_dyn = float(candidate.get("avgDynamicChars") or 0.0)

    base_map = {p["promptHash"]: p.get("matchedSkills", []) for p in baseline.get("perPrompt") or []}
    cand_map = {p["promptHash"]: p.get("matchedSkills", []) for p in candidate.get("perPrompt") or []}

    routing_diffs: list[dict[str, Any]] = []
    for ph in sorted(set(base_map) | set(cand_map)):
        b_skills = base_map.get(ph, [])
        c_skills = cand_map.get(ph, [])
        if b_skills != c_skills:
            routing_diffs.append({"promptHash": ph, "baseline": b_skills, "candidate": c_skills})

    cov_delta = round(cand_cov - base_cov, 1)
    dyn_delta = round(cand_dyn - base_dyn, 1)
    regressed = cov_delta < 0.0 or dyn_delta > max_char_growth
    return {
        "regressed": regressed,
        "coverageDeltaPct": cov_delta,
        "avgDynamicCharsDelta": dyn_delta,
        "routingChanges": len(routing_diffs),
        "routingDiffs": routing_diffs[:20],
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="sb_replay_bench.py", description="ShadiBrain deterministic offline replay bench")
    ap.add_argument("--prompts", default="", help="Optional JSONL or plain-text file of historical prompts")
    ap.add_argument("--traces-dir", default="", help="Optional directory containing session JSONL traces")
    ap.add_argument("--skills-dir", default="", help="Optional skills directory containing */SKILL.md")
    ap.add_argument("--router", default="", help="Optional static router markdown path for baseline char size")
    ap.add_argument("--limit", type=int, default=80)
    ap.add_argument("--top", type=int, default=4)
    ap.add_argument("--cache-audit", action="store_true")
    ap.add_argument("--compare", default="", help="Compare current replay against a baseline JSON snapshot")
    ap.add_argument("--out", default="", help="Write JSON snapshot to path")
    ap.add_argument("--json", action="store_true", dest="as_json")
    args = ap.parse_args(argv)

    res = run_replay_bench(
        prompts_file=Path(args.prompts) if args.prompts else None,
        limit=args.limit,
        run_cache_audit=args.cache_audit,
        router_path=Path(args.router) if args.router else None,
        skills_root=Path(args.skills_dir) if args.skills_dir else None,
        traces_dir=Path(args.traces_dir) if args.traces_dir else None,
        top_k=args.top,
    )

    exit_code = 0
    if args.compare:
        base = json.loads(Path(args.compare).read_text(encoding="utf-8-sig"))
        diff = compare_replays(base, res)
        res["comparison"] = diff
        if diff["regressed"]:
            exit_code = 1

    if args.out:
        out_p = Path(args.out).resolve()
        out_p.parent.mkdir(parents=True, exist_ok=True)
        out_p.write_text(json.dumps(res, indent=2) + "\n", encoding="utf-8", newline="\n")

    if args.as_json:
        print(json.dumps(res, indent=2))
    else:
        print(f"Replay Bench ({res['promptsReplayed']} prompts, digest={res['inputDigest']}, 0 API tokens):")
        print(
            f"  Router: static={res['staticRouterChars']} chars -> "
            f"dynamic avg={res['avgDynamicChars']} chars (-{res['routerSavingsPct']}%)"
        )
        print(f"  Coverage: {res['promptMatchCoveragePct']}% prompts matched >=1 skill")
        sl = res["skillListings"]
        print(
            f"  Skill listings: {sl['skillCount']} skills, {sl['totalListingChars']:,} chars "
            f"(~{sl['estListingTokens']:,} tokens), {sl['overCapCount']} over {SKILL_DESC_CAP}c cap"
        )
        if "comparison" in res:
            cmp = res["comparison"]
            status = "REGRESSED" if cmp["regressed"] else "OK"
            print(
                f"  Comparison [{status}]: coverage {cmp['coverageDeltaPct']:+.1f}%, "
                f"avgDynamicChars {cmp['avgDynamicCharsDelta']:+.1f}, routingChanges={cmp['routingChanges']}"
            )
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
