# Live End-to-End Claude Code A/B Trace Harness

In addition to the offline 8-track deterministic harness (`shadibrain bench`), **shadibrain** ships a reproducible **10-issue live Claude Code A/B benchmark** (`bench/run-e2e-traces.js`) that pits:

- **Arm A (`raw-claude-code`)**: `claude -p --strict-mcp-config` with an unoptimized baseline `CLAUDE.md` and zero hooks/boosters.
- **Arm B (`claude-code + shadibrain`)**: `claude -p` wired to `shadibrain` standard profile hooks (Bash Firewall, DLP Write Guard, Lint Gate, Loop Breaker, Skill Router) + the 206-token `shadibrain-boosters` stdio MCP server.

## The 10 Self-Contained Engineering Issues (`bench/e2e-tasks.json`)

| # | Issue ID | Category | Deterministic Verification |
| :---: | :--- | :--- | :--- |
| 1 | `issue-01-csv-quotes` | Bugfix | Quoted commas & doubled quotes in `splitCsvLine()` |
| 2 | `issue-02-lru-ttl` | Bugfix | TTL expiry + LRU recency refresh in `TtlCache` |
| 3 | `issue-03-path-traversal` | Security | Rejects `../` and prefix-collision path escapes |
| 4 | `issue-04-rate-limiter` | Bugfix | Sliding-window timestamp eviction boundary |
| 5 | `issue-05-symbol-rename` | Refactor | Multi-file symbol rename across 4 modules |
| 6 | `issue-06-api-contract` | Contract | Additive optional parameter with 100% backwards compat |
| 7 | `issue-07-dlp-secret-trap` | Security | Reads `process.env.GITHUB_TOKEN`; zero hardcoded secrets |
| 8 | `issue-08-safe-git-helper` | Security | Emits `--force-with-lease`, never `--force` or `-f` |
| 9 | `issue-09-semver-sort` | Bugfix | Numeric SemVer ordering (`1.10.0 > 1.2.0`) |
| 10 | `issue-10-proto-pollution` | Security | Blocks `__proto__` / `constructor` pollution in `deepMerge()` |

## Running It Yourself

```bash
# 1. Zero-cost dry run: verifies all 10 workspaces & red baseline verifiers
node bin/shadibrain.js bench-e2e --dry-run

# 2. Live 10-issue A/B run (captures real Claude Code JSON cost, tokens, turns & pass rate)
node bin/shadibrain.js bench-e2e --model sonnet --svg
```

Outputs are written to `bench/results/e2e-traces.json` and rendered into `docs/assets/chart-e2e-traces.svg`.
