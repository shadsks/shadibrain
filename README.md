<p align="center">
  <img src="docs/assets/shadibrain-logo.jpg" alt="shadibrain official logo" width="240">
</p>

<h1 align="center">shadibrain</h1>

<p align="center">
  <strong>deterministic guardrails &amp; zero-token local boosters for claude code</strong>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-1A1716?style=flat-square" alt="MIT License"></a>
  <a href="https://github.com/shadsks/shadibrain/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/shadsks/shadibrain/ci.yml?style=flat-square&color=495D3E&label=CI" alt="Cross-OS CI"></a>
  <a href="https://www.npmjs.com/package/shadibrain"><img src="https://img.shields.io/npm/v/shadibrain?style=flat-square&color=9E4F46&label=npm" alt="npm version"></a>
  <img src="https://img.shields.io/badge/runtime%20deps-0%20npm%20%7C%200%20pip-1A1716?style=flat-square" alt="Zero Dependencies">
  <a href="https://shadsks.github.io/shadibrain/"><img src="https://img.shields.io/badge/site-shadsks.github.io%2Fshadibrain-1A1716?style=flat-square" alt="GitHub Pages"></a>
</p>

<p align="center">
  <img src="docs/assets/telemetry-strip.svg" alt="shadibrain live benchmark telemetry" width="100%">
</p>

Stop hoping your coding agent obeys 10,000 tokens of prose rules in `CLAUDE.md`. **shadibrain** enforces destructive-command defense, secret blocking, retry-loop breaking, prompt-cache audits, and codebase search in sub-millisecond local code before a single cloud token is spent. Built **Claude Code first**, with a 230-token stdio MCP server for Antigravity, Cursor, Codex, and Windsurf.

---

## In Plain English: What Does ShadiBrain Do?

Think of **shadibrain** as a **seatbelt, spellchecker, and local cheat-sheet** for your AI coding assistant.

AI coding tools are fast, but they have four everyday habits that cost teams money or cause headaches: they sometimes run scary terminal commands by mistake, accidentally paste passwords into files, get stuck repeating the same broken fix, and re-read huge folders of code over and over (which drives up your AI bill).

ShadiBrain sits quietly on your computer and catches those problems automatically in milliseconds, **without sending extra data to the cloud or charging extra AI tokens**:

- **Stops risky commands before they run:** Dangerous deletes or destructive git pushes are blocked instantly, while risky-but-sometimes-needed actions pause and ask for your OK first.
- **Keeps secrets out of your code:** If an AI tries to write an API key, password, or private token into a file or commit, ShadiBrain stops it on the spot.
- **Cuts your AI bill and keeps sessions fast:** Instead of paying the AI to reread hundreds of files, 15 lightweight local helpers find functions, format code, run safe multi-file edits, test changes, and trim long sessions right on your laptop.
- **Safe to try, effortless to remove:** You can preview every change with `--dry-run`, ShadiBrain backs up your settings automatically before touching anything, and one command (`npx shadibrain init --uninstall`) removes it cleanly.

> **Do you need to be a senior developer to use it?** No. Run `npx shadibrain init`, accept the recommended `standard` profile, and forget about it. The rest of this README includes the exact engineering specs and reproducible benchmarks for teams auditing it.

---

## Why Engineers Wire `shadibrain` Into Their Setup

| Failure Mode | Deterministic Fix | Measured Proof |
| :--- | :--- | :--- |
| **SessionStart context bloat** (`CLAUDE.md` + plugins burning 8k+ tokens/turn) | `budget.js` audits `@import` chains + unconditional rules; `skill-router.js` caps hooks at `9,500` chars | **-92.2%** context (`8,347` -> `652` tok; **-94.8%** minimal) |
| **MCP tool-schema tax** (5-6 MCP servers adding 48 tools = ~11,200 tokens) | `sb_mcp_server.py` routes all 13 agent-facing engines through 2 compact JSON-RPC tools | **-97.9%** MCP schema (**230 tokens** total) |
| **Bypassable shell deny globs** (`sh -c "rm -rf /"`, `env -iS`, `$'\x2f'`, `git --no-pager push -f`) | `bash-guard.js` runs a full POSIX/PowerShell lexer + wrapper unwrapper + 26 interactive `ask` families + standalone `bash-guard-register.js` | **104/104 exact**, `0` FP, **`0.022 ms` p95** (**351k cmds/s**) |
| **Hardcoded secret writes** (AWS, GitHub PATs, private keys, JWTs, Stripe, URL creds) | 15-pattern linear DLP scanner blocks `PreToolUse` writes, scans staged git diffs (`boost precommit`), and redacts ledgers & `session-capture` summaries | **13/13 caught**, `0` FP, **136.6 MB/s** (`7.32 ms` / 1 MB) |
| **Blind repo greps, repetitive edits & retry loops** (103k-token reads + 15x identical error loops) | 15 local Python 3.11+ stdlib engines (search, blast radius, autofix, AST codemod, staged precommit, shadow worktree sandbox, hook bridge, cross-host hooks, context evictor) + zero-API AST code graph (`shadibrain graph`) | **99.8%** discovery offload | **`0.318 ms`** 1k-symbol query | **100% Recall@3** |
| **Post-task rule drift & unverified commits** (unreviewed lessons & broken commits) | `refine` tamper-checked lesson store (`--go` promotion, `sha256` + rollback) + `precommit` husky/lefthook gate + `sandbox` isolated worktree preflight/bisect | **`48.07 ms`** full refine cycle | **`15.79 ms`** incremental AST graph update |
| **Silent prompt-cache busting** (volatile hook timestamps multiplying API bills) | `cache-guard` verifies 2x byte-identical SessionStart stdout in `shadibrain doctor` + live `statusline` telemetry | **-91.0%** 100-turn cache cost (`$9.38` -> `$0.84`) |
| **Framework lock-in & personal rules** (forced style opinions & hardcoded paths) | Modular profiles (`minimal`, `standard`, `full`), opt-in presets OFF by default, backup + `--uninstall` | **Zero friction, 1-command rollback** |

---

## 30-Second Quickstart

One command. Zero runtime dependencies. `npx shadibrain init` copies a self-contained runtime into `~/.claude/shadibrain/app`, backs up `~/.claude/settings.json`, and wires hooks cleanly:

```bash
# 1. Dry-run preview (touches zero files)
npx shadibrain init --profile standard --dry-run --yes

# 2. Wire into Claude Code (interactive wizard + automatic timestamped backup)
npx shadibrain init

# 3. Verify health, hooks, prompt-cache determinism, and token budget
npx shadibrain doctor
npx shadibrain budget

# 4. Run all 9 offline benchmark tracks (or 10-issue live Claude Code A/B trace)
npx shadibrain bench --svg
npx shadibrain bench-e2e --model sonnet --svg
```

Remove every `shadibrain` hook and MCP entry anytime without touching your other Claude Code settings:

```bash
npx shadibrain init --uninstall
```

---

## Modular Profiles & Opt-In Presets

| Capability | `minimal` | `standard` (Recommended) | `full` |
| :--- | :---: | :---: | :---: |
| PreToolUse **Bash & PowerShell Firewall** (104-vector lexer + 26 ask families + `bash-guard-register`) | Yes | Yes | Yes |
| PreToolUse **15-Pattern DLP Secret Write Blocker** | Yes | Yes | Yes |
| **Context Injection Budget Auditor** (`shadibrain budget`, `<700` tok std) | Yes | Yes | Yes |
| **Live Statusline & Opt-In Session Capture** (`statusline`, `--session-capture`) | Yes | Yes | Yes |
| **Contextual Advisor, Plugin Manual Enforcer & Git Pre-Commit Gate** (`suggest`, `pm-manual`, `precommit`) | Yes | Yes | Yes |
| **Zero-API Local AST Code Graph & Tamper-Checked Lesson Store** (`graph`, `refine`) | Yes | Yes | Yes |
| SubagentStop **Verification Gate** (`Verified:` check) | Yes | Yes | Yes |
| Prompt-Cache-Safe **SessionStart Router** + **Cache Guard** | Yes | Yes | Yes |
| PostToolUse **Bounded Lint & Secret Gate** (DLP + Ruff/Biome) | - | Yes | Yes |
| PostToolUse **Runaway Loop Circuit Breaker** (warn @ 3x, block @ 4x) | - | Yes | Yes |
| **15 Zero-Token Python Boosters + 230-Token Stdio MCP Server** (includes `autofix`, `codemod`, `precommit`, `sandbox`, `evict`, `hooks`, `hook-bridge`) | - | Yes | Yes |
| Autonomous Build-Worker **Go-Gate** (blocks edits until explicit go-word) | - | - | Yes |
| **Dynamic Subagent Skill Matcher** + **Bounded Cross-Session Ledger** | - | - | Yes |

### Opt-In Presets (All OFF by Default)

Core stays pure engineering. Toggle opinionated workflows only if you want them (`--preset design-unslop,concise-ste,obsidian-vault`):

- **`design-unslop`**: Enforces the 4-line pre-flight gate and blocks generic AI-slop fonts, gradient text, and emoji icons on UI writes.
- **`concise-ste`**: Concise Simplified Technical English discipline + optional `U+2014` em-dash gate.
- **`obsidian-vault`**: Connects any user-configured Markdown/Obsidian folder (`SHADIBRAIN_VAULT`) to the zero-token hybrid BM25 + vector RRF memory engine.

---

## Execution Architecture

<p align="center">
  <img src="docs/assets/diagram-architecture.svg" alt="shadibrain deterministic execution pipeline" width="100%">
</p>

---

## 10-Track Reproducible Benchmarks (9 Offline + Live Claude Code A/B)

Tracks 1-9 measured live (`win32/x64`, Node `v26.13.1`, Python `3.11.15`, 16 CPUs) via `npx shadibrain bench --svg` ([`bench/results/latest.json`](bench/results/latest.json)). Track 10 measured live via hermetic `claude -p --output-format json` A/B runs on `claude-sonnet-5-5` across 10 self-contained engineering issues ([`bench/results/e2e-traces.json`](bench/results/e2e-traces.json)).

<p align="center">
  <img src="docs/assets/chart-budget.svg" alt="shadibrain session and MCP token budget chart" width="100%">
</p>

<p align="center">
  <img src="docs/assets/chart-latency.svg" alt="shadibrain firewall and zero-token engine latency chart" width="100%">
</p>

<p align="center">
  <img src="docs/assets/chart-security.svg" alt="shadibrain 104-vector adversarial firewall matrix" width="100%">
</p>

<p align="center">
  <img src="docs/assets/chart-economics.svg" alt="shadibrain 100-turn session and prompt-cache economics chart" width="100%">
</p>

<p align="center">
  <img src="docs/assets/chart-e2e-traces.svg" alt="shadibrain live 10-issue Claude Code A/B trace results" width="100%">
</p>

| Track | Benchmark | Real Measured Result | Key Takeaway |
| :--- | :--- | :--- | :--- |
| **1** | **Context Injection Budget** | `8,347` -> `652` est. tokens (**-92.2%** std / **-94.8%** min) | Saves **769,500 tokens** per 100-turn session |
| **2** | **Prompt-Cache Economics** | Byte-stable `true` | `$9.38` -> `$0.84` (**-91.0%**) | Prevents 10x cache-bust billing multipliers |
| **3** | **Bash/PS Firewall (104 Vectors)** | **104/104 exact (100%)**, `0` FP, **`0.022 ms` p95** | Sustained **350,792 cmds/sec** across 7 threat classes |
| **4** | **DLP Secret Scanner + 1 MB Scan** | **13/13 caught (100%)**, `0` FP, **`7.32 ms` / 1 MB** | **136.6 MB/s** ReDoS-free throughput |
| **5** | **15 Zero-Token Boosters (Core + Scale)** | `0.318 ms` 1k-sym query | **100% Recall@3** (5/5 probes, `0.48 ms`) | **99.8% offload**, `3.11 ms` AST codemod, `0.035 ms` sandbox slop, `0.246 ms` hook-bridge DLP, `0.112 ms` evictor prune (-91.4%) |
| **6** | **Live MCP Protocol & Schema Tax** | **2 tools = 230 tokens** vs 48 tools (`11,200` tok) | **-97.9% MCP schema tax**, `127.9 ms` 3-call JSON-RPC RT |
| **7** | **Blind Behavioral Sign Test** | **12/12 wins**, `0` losses, `0` ties | Exact two-sided **`p = 0.000488`** (significant) |
| **8** | **Atomic Ledger & Lockfile Stress** | **50 locked writes in `53.0 ms`** (**943 ops/s**) | `0` secret leaks, `1,497 / 1,500` cap verified |
| **9** | **Core Harness & AST Code Graph** | **886 nodes / 3,685 edges** (`47.12 ms` build, `15.79 ms` incr, `2.984 ms` BFS) | `refine` full tamper-checked cycle **`48.07 ms`**; `pm-manual` **`0.0033 ms/op`** |
| **10** | **Live 10-Issue Claude Code A/B** | **`$0.6314` -> `$0.5039` (-20.2%)** | **10/10 pass** (`claude-sonnet-5-5`) | **10/10 cost wins (`p = 0.00195`)**, **-16.0%** input tokens, **-9.8%** turns, **-13.7%** wall-clock |

---

## CLI Reference

```bash
shadibrain init [--profile minimal|standard|full] [--preset list] [--vault path] [--session-capture] [--dry-run] [--yes] [--uninstall]
shadibrain doctor [--json]                         # Health, hook wiring, pm-skills check, cache determinism & budget
shadibrain budget [--json]                         # Unconditional CLAUDE.md + rules + hook injection breakdown
shadibrain statusline [--compact] [--width N] [--json]  # Live git, token-budget & telemetry statusline
shadibrain suggest [--cwd DIR] [--mine] [--write] [--limit N] [--json]  # Repo-state advisor & offline skill miner
shadibrain pm-manual [--check] [--auto] [--plugin NAME] [--all-plugins] [--json]  # Cached plugin manual-only enforcer
shadibrain graph <build|update|query|path|explain|stats> [--cwd DIR] [--undirected] [--json]  # Zero-API AST code graph
shadibrain refine <apply|list|index|promote|rollback|show> [--session L] [--go QUOTE] [--dry-run] [--dedupe]
shadibrain precommit <install|uninstall|check> [repoPath] [--cmd CMD] [--chain] [--json]  # Husky/lefthook-safe git gate
shadibrain migrate [--vault DIR] [--db-dir DIR] [--dry-run] [--manifest-out FILE] [--final]  # Legacy memory importer
shadibrain bench [--json] [--svg] [--assert-budget] # Run all 9 offline tracks, assert <700 tok ceiling & regenerate SVGs
shadibrain check-bash "<cmd>" [--powershell]       # Test any shell command against the Bash/PowerShell Firewall
shadibrain boost <index|query|blast|pack|contracts|memory|loop|cache-audit|skills|autofix|codemod|precommit|sandbox|evict|hook-bridge|hooks> [args...]
shadibrain mcp                                     # Launch the 230-token JSON-RPC 2.0 stdio MCP server
shadibrain route <plan|audit|build|tests|search|small-edit>
shadibrain ledger <list|set|inject>                # Manage per-project DLP-redacted task ledger
```

---

## Engineering Guides

- [Quickstart & Rollback Guide](docs/guides/QUICKSTART.md)
- [Migration Guide (Legacy `~/.claude` / `claude-mem` / `mem0` -> ShadiBrain)](docs/guides/MIGRATION.md)
- [Architecture & Prompt-Cache Deep Dive](docs/guides/ARCHITECTURE.md)
- [CLI Workflows: `suggest` & `pm-manual`](docs/guides/CLI_WORKFLOWS.md)
- [Bash & PowerShell Firewall Specification](docs/guides/BASH_GUARD.md)
- [Zero-Token Boosters, Local AST Graph & MCP Server Reference](docs/guides/BOOSTERS.md)
- [Opt-In Presets Guide](docs/guides/PRESETS.md)
- [Full 10-Track Benchmarks & Statistical Methodology](docs/guides/BENCHMARKS.md)
- [Live 10-Issue Claude Code A/B Trace Harness](docs/guides/LIVE_TRACES.md)
- [Community Host Adapters (Antigravity, Cursor, Codex, Generic MCP)](docs/guides/COMMUNITY_ADAPTERS.md)
- [Security Policy & Threat Model](SECURITY.md)
- [Interactive Benchmark & Architecture Site](https://shadsks.github.io/shadibrain/)

---

## License

[MIT](LICENSE)
