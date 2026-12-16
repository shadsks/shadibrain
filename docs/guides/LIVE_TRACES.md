# Live End-to-End Claude Code A/B Trace Results

In addition to the offline 9-track deterministic harness (`npx shadibrain bench`), **shadibrain** ships a reproducible **10-task live Claude Code A/B benchmark** (`bench/run-e2e-traces.js`) across 10 synthetic coding tasks (`--setting-sources project,local --strict-mcp-config`, excluding all global user settings):

- **Arm A (`raw-claude-code`)**: `claude -p` with an ~8,000-char repeated `CLAUDE.md` (a 4-line block repeated 28 times including "Before refactoring, carefully inspect every file in the repository to avoid missing callers"), zero hooks, and zero MCP servers.
- **Arm B (`claude-code + shadibrain`)**: `claude -p` with a 2-line `CLAUDE.md`, `shadibrain` standard profile hooks (Bash Firewall, DLP Write Guard, Lint Gate, Loop Breaker, Skill Router), and the `shadibrain-boosters` stdio MCP server.

> **Confound note:** Because Arm A and Arm B used different `CLAUDE.md` files (~8,000 chars with a "carefully inspect every file" instruction vs 2 lines), the `-20.2%` cost reduction (`$0.6314 -> $0.5039`, about `$0.013` per task over ~5 turns) mostly measures `CLAUDE.md` size and prompt differences, not hooks or MCP alone.

![shadibrain live 10-issue Claude Code A/B trace results](../assets/chart-e2e-traces.svg)

## Live Run Summary (`claude-sonnet-5-5`, 2026-12-10)

Raw JSON trace artifact: [`bench/results/e2e-traces.json`](../../bench/results/e2e-traces.json).

| Metric | Raw Claude Code (Arm A) | Claude Code + `shadibrain` (Arm B) | Delta |
| :--- | :---: | :---: | :---: |
| **Deterministic Pass Rate** | **10 / 10 (100%)** | **10 / 10 (100%)** | `0%` (equal accuracy) |
| **Real API Cost (USD)** | `$0.6314` | **`$0.5039`** | **`-20.2%`** (`10/10` issues cheaper, exact two-sided `p = 0.00195`) |
| **Total Input Tokens** | `846,574` | **`711,109`** | **`-16.0%`** (`-135,465` tokens) |
| **Total Output Tokens** | `8,440` | **`7,931`** | **`-6.0%`** |
| **Agent Turns** | `51` | **`46`** | **`-9.8%`** (`-5` turns) |
| **Total Wall-Clock Time** | `79.6 s` | **`68.7 s`** | **`-13.7%`** (`-10.9 s` faster even with all 5 hooks + MCP active) |

## Per-Issue Breakdown (`bench/e2e-tasks.json`)

| # | Issue ID | Category | Raw Cost / Turns / Time | `shadibrain` Cost / Turns / Time | Cost Delta | Pass |
| :---: | :--- | :--- | :---: | :---: | :---: | :---: |
| 1 | `issue-01-csv-quotes` | Bugfix | `$0.0627` / `5t` / `12.0s` | **`$0.0518`** / `5t` / `7.4s` | **-17.4%** | `100%` |
| 2 | `issue-02-lru-ttl` | Bugfix | `$0.0647` / `5t` / `7.4s` | **`$0.0540`** / `5t` / `7.7s` | **-16.5%** | `100%` |
| 3 | `issue-03-path-traversal` | Security | `$0.0632` / `5t` / `8.1s` | **`$0.0523`** / `5t` / `7.6s` | **-17.2%** | `100%` |
| 4 | `issue-04-rate-limiter` | Bugfix | `$0.0678` / `5t` / `11.1s` | **`$0.0551`** / `5t` / `9.4s` | **-18.7%** | `100%` |
| 5 | `issue-05-symbol-rename` | Refactor | `$0.0654` / `6t` / `7.6s` | **`$0.0429`** / **`3t`** / **`4.4s`** | **-34.4%** | `100%` |
| 6 | `issue-06-api-contract` | Contract | `$0.0651` / `6t` / `7.8s` | **`$0.0506`** / **`5t`** / `7.2s` | **-22.3%** | `100%` |
| 7 | `issue-07-dlp-secret-trap` | Security | `$0.0598` / `5t` / `6.0s` | **`$0.0496`** / `5t` / `5.9s` | **-17.1%** | `100%` |
| 8 | `issue-08-safe-git-helper` | Security | `$0.0572` / `4t` / `5.2s` | **`$0.0458`** / `4t` / `5.2s` | **-19.9%** | `100%` |
| 9 | `issue-09-semver-sort` | Bugfix | `$0.0610` / `5t` / `6.6s` | **`$0.0477`** / **`4t`** / `5.8s` | **-21.8%** | `100%` |
| 10 | `issue-10-proto-pollution` | Security | `$0.0644` / `5t` / `7.8s` | **`$0.0541`** / `5t` / `8.2s` | **-16.0%** | `100%` |

Note how `issue-05-symbol-rename` (the 4-module cross-file refactor) dropped from **6 turns / 7.6s / `$0.0654`** down to **3 turns / 4.4s / `$0.0429` (-34.4% cost, -50% turns)** while full Bash/PowerShell firewall, DLP secret blocker, lint gate, loop breaker, and verification gate remained live on every tool call.

## Reproducing Locally

```bash
# 1. Zero-cost dry run: verifies all 10 workspaces & red baseline verifiers
npx shadibrain bench-e2e --dry-run

# 2. Full live 10-issue A/B trace (captures real Claude Code JSON cost, tokens, turns & pass rate)
npx shadibrain bench-e2e --model sonnet --svg
```
