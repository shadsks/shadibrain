#!/usr/bin/env python3
"""shadibrain Zero-Token Booster CLI (Python 3.11+ stdlib only, 0 LLM tokens, 0 pip deps).

Subcommands:
  index [repos...]           # Incremental SQLite FTS5 cross-language symbol index
  query <term> [--limit N]   # Sub-10ms zero-token symbol lookup
  blast [files...] [--cwd .] # AST reverse-dependency + git co-change + minimal test slicer
  pack --brief "..." [--cwd] # Pre-spawn <auto-context> packer (<=1,200 chars)
  contracts snapshot|diff    # AST + TypeScript + JSON schema breaking/additive drift oracle
  memory index|query|gc      # Hybrid SQLite FTS5 BM25 + 128-dim vector RRF + temporal decay
  loop --session ... --tool  # Runaway error/edit-thrash circuit breaker
  cache-audit [--hook ...]   # Byte-stability prompt-cache prefix auditor
  skills --prompt "..."      # Zero-token TF-IDF/keyword dynamic skill matcher
  autofix fix|detect|squeeze # Zero-token multi-language autofix & error squeezer
  codemod --op ...|--spec .. # Safe multi-file AST codemod engine (Python & JS/TS)
  precommit [--cwd .]        # Staged-diff secret DLP, anti-slop & AST taint gate
  sandbox slop|preflight|bisect # Isolated worktree slop, preflight & hunk bisect
  evict [--max-tokens N]     # LRU + relevance-weighted transcript pruner (pinned anchors)
  hook-bridge <stage>        # Hook stdin/stdout JSON bridge with timeout guard + fail policy
  hooks <host> <event>       # Cross-host lifecycle dispatcher (claude, antigravity, cursor, generic)
  bandit pick|record|leaderboard|reset # Empirical UCB1/Thompson model-route optimizer
  brief --brief "..."|--validate FILE  # Compact <worker-ir> brief compiler (<8k cap) & validator
  graph-daemon index|query|serve|status|stop # Incremental AST watcher & localhost health daemon
  nervous tick|status|alerts|daemon          # Periodic drift, budget & repo-health tick engine
  telemetry record|summary|compact|export    # Privacy-first local token & latency metrics store
  replay audit|run|compare                   # Deterministic session-trace replay & skill-listing bench
  auto-refine mine|distill|status            # Post-run workflow n-gram & failure-pattern extractor
  inkling-jobs enqueue|list|cancel|drain|status # Local SQLite async task queue & housekeeping
  inkling-triage classify|pre-review|fuzz|qcache # Deterministic P0-P3 issue classifier & local triage
"""

from __future__ import annotations

import importlib
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

DISPATCH: dict[str, tuple[str, list[str]]] = {
    "index": ("sb_symbol_index", ["index"]),
    "query": ("sb_symbol_index", ["query"]),
    "blast": ("sb_blast_radius", []),
    "pack": ("sb_context_pack", []),
    "contracts": ("sb_contract_oracle", []),
    "memory": ("sb_hybrid_memory", []),
    "loop": ("sb_loop_breaker", []),
    "cache-audit": ("sb_cache_guard", ["audit"]),
    "skills": ("sb_skill_match", []),
    "autofix": ("sb_autofix", []),
    "codemod": ("sb_ast_codemod", []),
    "precommit": ("sb_git_precommit", []),
    "sandbox": ("sb_shadow_sandbox", []),
    "evict": ("sb_context_evictor", []),
    "evictor": ("sb_context_evictor", []),
    "hook-bridge": ("sb_hook_bridge", []),
    "hooks": ("sb_universal_hooks", []),
    "bandit": ("sb_bandit_router", []),
    "brief": ("sb_brief_compiler", []),
    "graph-daemon": ("sb_graph_daemon", []),
    "nervous": ("sb_nervous_system", []),
    "telemetry": ("sb_telemetry", []),
    "replay": ("sb_replay_bench", []),
    "auto-refine": ("sb_auto_refine", []),
    "inkling-jobs": ("sb_inkling_jobs", []),
    "inkling-triage": ("sb_inkling_triage", []),
}


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if not args or args[0] in ("-h", "--help", "list"):
        print(__doc__.strip())
        return 0
    cmd, rest = args[0], args[1:]
    entry = DISPATCH.get(cmd)
    if not entry:
        print(f"Unknown booster command: {cmd}\n\n{__doc__.strip()}", file=sys.stderr)
        return 2
    mod_name, prefix = entry
    mod = importlib.import_module(mod_name)
    return int(mod.main([*prefix, *rest]))


if __name__ == "__main__":
    raise SystemExit(main())
