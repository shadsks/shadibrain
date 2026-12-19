#!/usr/bin/env python3
"""ShadiBrain Booster: Automated Post-Run Failure-Pattern & Macro Extractor (0 tokens).

Mines local action logs and loop-breaker state after agent runs to surface
actionable, zero-token improvements without LLM calls:
  1. Workflow n-gram miner: finds repeated 3-5 step tool sequences across
     sessions, prunes subsumed sub-sequences, and scaffolds deterministic
     Python macro drafts (`runtime/macro-drafts/<id>.py`).
  2. Failure-pattern & loop-breaker cluster extractor: scans `runtime/loop-breaker/*.json`
     (error streaks & file edit thrash) and failed action log entries.
  3. Schema-valid `shadibrain refine` proposal generator: outputs PII- and
     secret-masked proposal JSON objects compatible with `shadibrain refine apply`.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import time
from collections import Counter, defaultdict
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import sb_telemetry as telemetry
from _paths import runtime_dir, shadibrain_home

MIN_REPEATS_DEFAULT = 3
MIN_SESSIONS_DEFAULT = 2
MIN_TRIP_COUNT = 2
MIN_THRASH_EDITS = 5
RESERVED_IDS = frozenset({"guardrails", "shadibrain", "skill-router", "status", "base"})
BAD_TITLE_RE = re.compile(r"[\x00-\x1f\x7f\x85\u2028\u2029|]+")


def _slug(text: str, prefix: str = "auto") -> str:
    s = re.sub(r"[^a-z0-9]+", "-", str(text or "").lower()).strip("-")
    if not s or not s[0].isalnum():
        s = f"{prefix}-{s}" if s else f"{prefix}-item"
    s = s[:60].rstrip("-")
    if s in RESERVED_IDS:
        s = f"{prefix}-{s}"
    return s


def _clean_title(text: str, limit: int = 78) -> str:
    safe = telemetry.strip_pii(BAD_TITLE_RE.sub(" ", str(text or "")), max_len=limit)
    return re.sub(r"\s+", " ", safe).strip()[:limit] or "Auto-refined lesson"


def _clean_quote(text: str, limit: int = 290) -> str:
    safe = telemetry.strip_pii(str(text or ""), max_len=limit - 2)
    safe = safe.replace('"', "'").replace("\n", " ").strip()
    return f'"{safe}"'


def _clean_evidence_ref(name: str, line: int = 1) -> str:
    token = re.sub(r"\s+", "_", Path(name).name or "actions.jsonl")
    return f"{token}:{max(1, int(line))}"


def load_action_logs(log_path: Path | None = None) -> list[dict[str, Any]]:
    p = log_path.resolve() if log_path else (shadibrain_home() / "logs" / "actions.jsonl")
    if not p.is_file():
        return []
    rows: list[dict[str, Any]] = []
    for idx, raw in enumerate(p.read_text(encoding="utf-8", errors="ignore").splitlines(), start=1):
        ln = raw.strip()
        if not ln:
            continue
        try:
            obj = json.loads(ln)
        except ValueError:
            continue
        if isinstance(obj, dict):
            obj.setdefault("_line", idx)
            rows.append(obj)
    return rows


def load_loop_breaker_trips(state_dir: Path | None = None) -> list[dict[str, Any]]:
    """Inspect ShadiBrain loop-breaker state files for recurring error streaks and file thrash."""
    base = state_dir.resolve() if state_dir else runtime_dir()
    candidates: list[Path] = []
    lb_dir = base / "loop-breaker"
    if lb_dir.is_dir():
        candidates.extend(sorted(lb_dir.glob("*.json")))
    if base.is_dir():
        for p in sorted(base.glob("*loop*.json")):
            if p.is_file() and p not in candidates:
                candidates.append(p)
        if base.name == "loop-breaker":
            for p in sorted(base.glob("*.json")):
                if p.is_file() and p not in candidates:
                    candidates.append(p)

    trips: list[dict[str, Any]] = []
    for p in candidates:
        try:
            data = json.loads(p.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict):
            continue

        streaks = data.get("errorStreaks") or data.get("streaks") or data.get("errors") or {}
        if isinstance(streaks, dict):
            for sig, info in sorted(streaks.items()):
                cnt = int(info.get("count", 0)) if isinstance(info, dict) else int(info or 0)
                if cnt >= MIN_TRIP_COUNT:
                    trips.append({
                        "kind": "error-streak",
                        "source": p.name,
                        "sig": telemetry.strip_pii(str(sig), max_len=120),
                        "count": cnt,
                    })

        file_edits = data.get("fileEdits") or {}
        if isinstance(file_edits, dict) and streaks:
            for fp, cnt_raw in sorted(file_edits.items()):
                try:
                    cnt = int(cnt_raw or 0)
                except (TypeError, ValueError):
                    continue
                if cnt >= MIN_THRASH_EDITS:
                    trips.append({
                        "kind": "file-thrash",
                        "source": p.name,
                        "sig": f"edit-thrash:{Path(str(fp)).name}",
                        "count": cnt,
                    })

    trips.sort(key=lambda t: (-t["count"], t["sig"]))
    return trips


def mine_failure_clusters(rows: list[dict[str, Any]], min_count: int = MIN_TRIP_COUNT) -> list[dict[str, Any]]:
    """Extract repeated failure signatures directly from action log rows."""
    counts: Counter[str] = Counter()
    first_line: dict[str, int] = {}
    for r in rows:
        ok_val = r.get("ok")
        err = str(r.get("error") or "").strip()
        if ok_val is False or err:
            tool = str(r.get("tool") or "tool").strip()
            head = str(r.get("head") or "").strip()
            sig_src = err or f"{tool}:{head}"
            sig = telemetry.strip_pii(re.sub(r"\s+", " ", sig_src), max_len=120)
            counts[sig] += 1
            first_line.setdefault(sig, int(r.get("_line") or 1))

    clusters: list[dict[str, Any]] = []
    for sig, cnt in counts.most_common(12):
        if cnt >= min_count:
            clusters.append({
                "kind": "action-failure",
                "sig": sig,
                "count": cnt,
                "line": first_line[sig],
            })
    return clusters


def mine_workflows(
    rows: list[dict[str, Any]],
    min_repeats: int = MIN_REPEATS_DEFAULT,
    min_sessions: int = MIN_SESSIONS_DEFAULT,
) -> list[dict[str, Any]]:
    """Extract maximal repeated 3..5 step tool+head n-grams across sessions."""
    by_session: dict[str, list[str]] = defaultdict(list)
    for r in rows:
        sess = str(r.get("session") or "default")
        tool = telemetry.strip_pii(str(r.get("tool") or "").strip(), max_len=40)
        head = telemetry.strip_pii(str(r.get("head") or "").strip(), max_len=48)
        if not tool:
            continue
        step = f"{tool}:{head}" if head else tool
        by_session[sess].append(step)

    seq_counts: Counter[tuple[str, ...]] = Counter()
    seq_sessions: dict[tuple[str, ...], set[str]] = defaultdict(set)

    for sess, steps in by_session.items():
        for n in (3, 4, 5):
            for i in range(len(steps) - n + 1):
                gram = tuple(steps[i : i + n])
                if len(set(gram)) < 2:
                    continue
                seq_counts[gram] += 1
                seq_sessions[gram].add(sess)

    found: list[dict[str, Any]] = []
    for gram, cnt in seq_counts.most_common(100):
        sess_cnt = len(seq_sessions[gram])
        if cnt >= min_repeats and sess_cnt >= min_sessions:
            found.append({
                "steps": list(gram),
                "count": cnt,
                "sessions": sess_cnt,
                "estTokensSavedPerRun": len(gram) * 650,
            })

    pruned: list[dict[str, Any]] = []
    for item in found:
        st = " -> ".join(item["steps"])
        if any(st in " -> ".join(other["steps"]) and len(other["steps"]) > len(item["steps"]) for other in found):
            continue
        pruned.append(item)
    return pruned[:12]


def build_refine_proposals(
    workflows: list[dict[str, Any]],
    trips: list[dict[str, Any]],
    failures: list[dict[str, Any]],
    log_path: Path,
) -> list[dict[str, Any]]:
    """Build proposals strictly matching src/core/refine.js validation rules."""
    proposals: list[dict[str, Any]] = []
    seen_ids: set[str] = set()

    for wf in workflows[:5]:
        chain = telemetry.strip_pii(" -> ".join(wf["steps"]), max_len=200)
        h = hashlib.sha256(chain.encode("utf-8")).hexdigest()[:6]
        lid = _slug(f"macro-{wf['steps'][0].split(':')[0]}-{h}", prefix="macro")
        if lid in seen_ids:
            continue
        seen_ids.add(lid)
        proposals.append({
            "summary": f"Automate repeated {len(wf['steps'])}-step workflow ({wf['count']}x across {wf['sessions']} sessions)",
            "evidence": [
                _clean_evidence_ref(log_path.name, 1),
                _clean_quote(f"{chain} repeated {wf['count']} times across {wf['sessions']} sessions"),
            ],
            "edits": [{
                "action": "create",
                "kind": "memory",
                "id": lid,
                "title": _clean_title(f"Graduated workflow candidate: {chain}"),
                "content": telemetry.strip_pii(
                    f"Detected recurring {len(wf['steps'])}-step tool sequence ({wf['count']}x / {wf['sessions']} sessions).\n"
                    f"Sequence: {chain}\n"
                    f"Action: prefer the generated zero-token macro in runtime/macro-drafts/{lid}.py over repeated tool loops.",
                    max_len=1150,
                ),
            }],
        })

    combined_failures: list[dict[str, Any]] = []
    for trip in trips[:4]:
        combined_failures.append({
            "source": trip["source"],
            "line": 1,
            "sig": trip["sig"],
            "count": trip["count"],
            "kind": trip["kind"],
        })
    for fc in failures[:4]:
        combined_failures.append({
            "source": log_path.name,
            "line": fc["line"],
            "sig": fc["sig"],
            "count": fc["count"],
            "kind": fc["kind"],
        })

    for item in combined_failures[:5]:
        sig = item["sig"]
        h = hashlib.sha256(sig.encode("utf-8")).hexdigest()[:6]
        lid = _slug(f"guard-{sig[:20]}-{h}", prefix="guard")
        if lid in seen_ids:
            continue
        seen_ids.add(lid)
        proposals.append({
            "summary": f"Prevent recurring {item['kind']} failure ({item['count']}x)",
            "evidence": [
                _clean_evidence_ref(item["source"], item["line"]),
                _clean_quote(f"{item['kind']} hit {item['count']}x on signature {sig[:100]}"),
            ],
            "edits": [{
                "action": "create",
                "kind": "memory",
                "id": lid,
                "title": _clean_title(f"Avoid recurring failure: {sig[:48]}"),
                "content": telemetry.strip_pii(
                    f"Recurring failure ({item['kind']}, {item['count']}x): {sig}\n"
                    "Action: run `shadibrain boost sandbox preflight` before retrying edits.",
                    max_len=1150,
                ),
            }],
        })

    return proposals


def scaffold_macro_script(workflow: dict[str, Any], macro_id: str) -> str:
    chain = telemetry.strip_pii(" -> ".join(workflow["steps"]), max_len=200)
    steps_json = json.dumps(workflow["steps"], indent=4)
    return (
        "#!/usr/bin/env python3\n"
        f'"""Auto-graduated zero-token macro draft: {macro_id}\n\n'
        f"Observed {workflow['count']}x across {workflow['sessions']} sessions:\n"
        f"  {chain}\n"
        f"Estimated savings: ~{workflow['estTokensSavedPerRun']} LLM tokens per invocation.\n"
        '"""\n\n'
        "from __future__ import annotations\n\n"
        "import argparse\n"
        "import json\n"
        "from pathlib import Path\n\n"
        f"STEPS = {steps_json}\n\n\n"
        "def run(cwd: Path, dry_run: bool = True) -> dict:\n"
        "    return {\n"
        f'        "macro": "{macro_id}",\n'
        '        "cwd": str(cwd.resolve()),\n'
        '        "dryRun": dry_run,\n'
        '        "steps": STEPS,\n'
        "    }\n\n\n"
        "def main() -> int:\n"
        f'    ap = argparse.ArgumentParser(description="Graduated macro: {macro_id}")\n'
        '    ap.add_argument("--cwd", default=".")\n'
        '    ap.add_argument("--apply", action="store_true")\n'
        "    args = ap.parse_args()\n"
        "    print(json.dumps(run(Path(args.cwd), dry_run=not args.apply), indent=2))\n"
        "    return 0\n\n\n"
        'if __name__ == "__main__":\n'
        "    raise SystemExit(main())\n"
    )


def _atomic_write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{time.time_ns()}.tmp")
    tmp.write_text(text, encoding="utf-8", newline="\n")
    try:
        os.replace(tmp, path)
    except OSError:
        tmp.unlink(missing_ok=True)
        raise


def mine_and_distill(
    log_path: Path | None = None,
    state_dir: Path | None = None,
    out_root: Path | None = None,
    min_repeats: int = MIN_REPEATS_DEFAULT,
    min_sessions: int = MIN_SESSIONS_DEFAULT,
    write_drafts: bool = False,
) -> dict[str, Any]:
    lp = log_path.resolve() if log_path else (shadibrain_home() / "logs" / "actions.jsonl")
    rows = load_action_logs(lp)
    trips = load_loop_breaker_trips(state_dir)
    failures = mine_failure_clusters(rows)
    workflows = mine_workflows(rows, min_repeats=min_repeats, min_sessions=min_sessions)
    proposals = build_refine_proposals(workflows, trips, failures, lp)

    written_proposals: list[str] = []
    written_macros: list[str] = []
    if write_drafts:
        rt = out_root.resolve() if out_root else runtime_dir()
        pdir = rt / "auto-proposals"
        mdir = rt / "macro-drafts"
        for prop in proposals:
            pid = prop["edits"][0]["id"]
            pf = pdir / f"{pid}.json"
            _atomic_write(pf, json.dumps(prop, indent=2) + "\n")
            written_proposals.append(str(pf))
        for wf in workflows[:5]:
            chain = telemetry.strip_pii(" -> ".join(wf["steps"]), max_len=200)
            h = hashlib.sha256(chain.encode("utf-8")).hexdigest()[:6]
            mid = _slug(f"macro-{wf['steps'][0].split(':')[0]}-{h}", prefix="macro")
            mf = mdir / f"{mid}.py"
            _atomic_write(mf, scaffold_macro_script(wf, mid))
            written_macros.append(str(mf))

    return {
        "eventsScanned": len(rows),
        "loopTripsFound": len(trips),
        "failureClustersFound": len(failures),
        "workflows": workflows,
        "proposals": proposals,
        "writtenProposals": written_proposals,
        "writtenMacros": written_macros,
        "generatedAt": datetime.now(UTC).isoformat(),
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="sb_auto_refine.py", description="ShadiBrain post-run failure-pattern & macro extractor")
    ap.add_argument("--log", default="", help="Override actions.jsonl path")
    ap.add_argument("--state-dir", default="", help="Override loop-breaker runtime state directory")
    ap.add_argument("--out-dir", default="", help="Override output directory for --write-drafts")
    ap.add_argument("--min-repeats", type=int, default=MIN_REPEATS_DEFAULT)
    ap.add_argument("--min-sessions", type=int, default=MIN_SESSIONS_DEFAULT)
    ap.add_argument("--write-drafts", action="store_true", help="Write refine proposal JSONs & Python macro drafts")
    ap.add_argument("--json", action="store_true", dest="as_json")
    args = ap.parse_args(argv)

    res = mine_and_distill(
        log_path=Path(args.log) if args.log else None,
        state_dir=Path(args.state_dir) if args.state_dir else None,
        out_root=Path(args.out_dir) if args.out_dir else None,
        min_repeats=args.min_repeats,
        min_sessions=args.min_sessions,
        write_drafts=args.write_drafts,
    )
    if args.as_json:
        print(json.dumps(res, indent=2))
    else:
        print(
            f"Auto-Refine: scanned {res['eventsScanned']} events, "
            f"{res['loopTripsFound']} loop trips, {res['failureClustersFound']} failure clusters"
        )
        print(f"  Graduable workflows: {len(res['workflows'])}, refine proposals: {len(res['proposals'])}")
        for wf in res["workflows"][:6]:
            print(
                f"    - {' -> '.join(wf['steps'])} "
                f"({wf['count']}x / {wf['sessions']} sessions, ~{wf['estTokensSavedPerRun']} tok/run)"
            )
        if res["writtenProposals"]:
            print(f"  Wrote {len(res['writtenProposals'])} proposals & {len(res['writtenMacros'])} macro drafts.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
