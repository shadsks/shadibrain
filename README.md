<p align="center">
  <img src="docs/assets/shadibrain-logo.jpg" alt="shadibrain official logo" width="240">
</p>

<h1 align="center">shadibrain</h1>

<p align="center">
  <strong>blocks secrets and destructive shell commands for claude code</strong>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-1A1716?style=flat-square" alt="MIT License"></a>
  <a href="https://github.com/shadsks/shadibrain/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/shadsks/shadibrain/ci.yml?style=flat-square&color=495D3E&label=CI" alt="Cross-OS CI"></a>
  <a href="https://www.npmjs.com/package/shadibrain"><img src="https://img.shields.io/npm/v/shadibrain?style=flat-square&color=9E4F46&label=npm" alt="npm version"></a>
  <img src="https://img.shields.io/badge/rust%20engine-shadibrain--engine%202.0-1A1716?style=flat-square" alt="Rust + Blood Engine">
  <img src="https://img.shields.io/badge/runtime%20deps-0%20npm%20%7C%200%20pip-1A1716?style=flat-square" alt="Zero Dependencies">
  <a href="https://shadsks.github.io/shadibrain/"><img src="https://img.shields.io/badge/site-shadsks.github.io%2Fshadibrain-1A1716?style=flat-square" alt="GitHub Pages"></a>
</p>

<p align="center">
  <img src="docs/assets/telemetry-strip.svg" alt="shadibrain live benchmark telemetry" width="100%">
</p>

**shadibrain v2.0** is a deterministic safety firewall, Rust + Blood native execution engine, AEP capability lattice, and 25-tool zero-token booster stack for AI coding agents.
It blocks hardcoded secrets and destructive shell commands before they run, compresses noisy CLI output, and cuts token burn across 7 coding agent hosts (Claude Code, Antigravity, Cursor, OpenCode, Hermes, Qoder, and generic `AGENTS.md`).

---

## Rust + Blood Native Engine (`engine/`)

For sub-millisecond native execution without interpreter startup overhead, `shadibrain v2.0` ships **`shadibrain-engine`** (`engine/`, Rust 2021) fused with the **Blood** zero-token local toolchain (`blood-browser` + `bloodbag`):

- **Single LTO-stripped binary (`cargo build --release`)**: Fuses `guards.rs` (DLP + Bash firewall), `policy.rs` (AEP capability lattice), `db.rs` (bundled SQLite WAL), `loop_breaker.rs`, `bandit.rs` (UCB1/Thompson model router), `router.rs` (health-aware failover), `ledger.rs`, `lifecycle.rs`, `statusline.rs`, `telemetry.rs`, and `mcp.rs` (native stdio JSON-RPC 2.0 MCP server).
- **21 native Rust unit tests** passing in `0.06s` (`cd engine && cargo test`), running alongside the zero-dependency Node.js (`312` tests) and Python 3.11+ (`162` tests) runtimes.
- **Blood Toolchain Ready**: Integrates natively with `blood-browser` (sole browser automation engine) and `bloodbag` (`bgrep`, `bfd`, `bjq`, `bawk`, `bcsv`, `btoml`, `bdiff`, `markitdown`, `bloodwall`) via the modular Skill Packs (`skills/registry.json`) and MCP One-Owner Router (`src/mcp/mcp-router.js`).

```bash
# Build and test the native Rust + Blood engine locally
cd engine && cargo test && cargo build --release
```

---

## What Does shadibrain Do?

AI coding tools can run destructive terminal commands by mistake, write passwords or API keys into files, repeat the same failing edit, or re-read large folders of code on every task.

shadibrain runs locally on your computer alongside Claude Code and stops those four problems before they happen, without sending extra data to the cloud or using extra AI tokens:

- **Blocks destructive commands:** Recursive root or home deletes and force-pushes are blocked before they execute. Destructive commands that are sometimes legitimate (such as `git reset --hard` or `terraform destroy`) pause and ask for your confirmation first.
- **Blocks leaked secrets in file edits:** When an agent uses Claude Code's `Write`, `Edit`, or `MultiEdit` tools to write an API key, password, private key, or token, shadibrain blocks the write locally. Known limits: Bash commands (such as `echo KEY > .env`) are not secret-scanned, and staged git commit scanning requires opting in with `shadibrain precommit install`.
- **Reduces token usage:** Instead of paying the model to re-read whole folders, 25 local Python tools search symbols, check edit impact, format files, run AST refactors, test changes in a temporary worktree, route models, compile compact briefs, watch symbol graphs, track local telemetry, replay prompts, triage tasks, and compact long sessions at $0 in model tokens.
- **Reversible setup:** Preview changes with `--dry-run`. Every install writes a timestamped backup of `~/.claude/settings.json`, and `npx shadibrain init --uninstall` removes every shadibrain hook and MCP entry.

> You do not need to edit config files by hand. Run `npx shadibrain init` and choose the `standard` profile. The rest of this README documents the technical behavior and reproducible benchmarks.

---

## What It Blocks and What It Saves

| Failure Mode | Deterministic Fix | Measured Result |
| :--- | :--- | :--- |
| **Hardcoded secret writes** (AWS, GitHub PATs, private keys, JWTs, Stripe, URL creds) | 15-pattern DLP scanner blocks `PreToolUse` `Write`/`Edit`/`MultiEdit` writes (Bash commands are not secret-scanned); opt-in staged git scan via `shadibrain precommit install`; redacts ledgers & `session-capture` summaries | **13/13 caught**, `0` FP |
| **Bypassable shell deny globs** (`sh -c "rm -rf /"`, `env -iS`, `$'\x2f'`, `git --no-pager push -f`) | `bash-guard.js` runs a POSIX/PowerShell lexer + wrapper unwrapper + 26 interactive `ask` families + standalone `bash-guard-register.js` | **104/104 exact**, `0` FP, **`0.013 ms` p95** |
| **SessionStart context bloat** (`CLAUDE.md` + plugins using 8k+ tokens/turn) | `budget.js` audits `@import` chains + unconditional rules so you can trim them (`init` does not edit your `CLAUDE.md`); `skill-router.js` caps hooks at `9,500` chars | **652 tok** shadibrain standard footprint (**432** min) vs example `8,347`-tok config fixture |
| **Compact local MCP server** (25 local code-analysis tools in one stdio server) | `sb_mcp_server.py` routes all 25 zero-token engines through 2 compact JSON-RPC tools | **+245 tokens** schema overhead per request (2 tools, `<350` ceiling) |
| **Blind repo greps, repetitive edits & retry loops** (159k-token reads + repeated identical error loops) | 25 local Python 3.11+ stdlib engines (search, blast radius, autofix, AST codemod, staged precommit, shadow worktree sandbox, hook bridge, cross-host hooks, context evictor, bandit router, brief compiler, graph daemon, nervous system, telemetry, replay bench, auto-refine, inkling queue/triage) + zero-API AST code graph (`shadibrain graph`) | **99.9%** discovery offload \| **`0.645 ms`** 1k-symbol query \| **100% Recall@3** (frozen fixture) |
| **Post-task rule drift & unverified commits** (unreviewed lessons & broken commits) | `refine` tamper-checked lesson store (`--go` promotion, `sha256` + rollback) + `precommit` husky/lefthook gate + `sandbox` isolated worktree preflight/bisect | **`21.36 ms`** full refine cycle \| **`29.17 ms`** incremental AST graph update |
| **Silent prompt-cache busting** (volatile hook timestamps multiplying API bills) | `cache-guard` verifies 2x byte-identical SessionStart stdout in `shadibrain doctor` + live `statusline` telemetry | Detects volatile hooks (**$6.25 -> $0.31**, `-95.0%` on 25k prefix / 100 turns) |
| **Framework lock-in & personal rules** (forced style opinions & hardcoded paths) | Modular profiles (`minimal`, `standard`, `full`), opt-in presets OFF by default, backup + `--uninstall` | **Timestamped backup, 1-command uninstall** |

---

## Install

Requires Node.js 18+ (and Python 3.11+ for `standard` and `full` boosters). Zero runtime dependencies.

> **Important:** Use **either** the CLI installer (`npx shadibrain init`) **or** the Claude Code plugin install below, not both. Installing both registers every hook twice (once in `~/.claude/settings.json` and once via `.claude-plugin/plugin.json`).

### Option A: CLI Installer (`npx shadibrain init`)

Copies a self-contained runtime into `~/.claude/shadibrain/app`, backs up `~/.claude/settings.json`, and wires hooks:

```bash
# 1. Wire into Claude Code (interactive wizard + automatic timestamped backup)
npx shadibrain init

# Optional: dry-run preview (touches zero files)
npx shadibrain init --profile standard --dry-run --yes

# 2. Verify health, hooks, prompt-cache determinism, and token budget
npx shadibrain doctor
npx shadibrain budget

# 3. Optional: enable opt-in git pre-commit scanning in a repo
npx shadibrain precommit install

# 4. Run all 9 offline benchmark tracks (or 10-task live Claude Code A/B trace)
npx shadibrain bench --svg
npx shadibrain bench-e2e --model sonnet --svg
```

Remove every `shadibrain` hook and MCP entry anytime without touching your other Claude Code settings:

```bash
npx shadibrain init --uninstall
```

### Option B: Claude Code Plugin (`.claude-plugin/plugin.json`)

If you prefer loading shadibrain as a Claude Code plugin instead of editing `~/.claude/settings.json`:

```bash
# Clone the repo locally, then load the plugin directory in Claude Code
git clone https://github.com/shadsks/shadibrain.git
claude --plugin-dir ./shadibrain

# Or validate the plugin manifest locally
claude plugin validate --strict ./shadibrain
```

Do not also run `npx shadibrain init` when using `--plugin-dir` or Claude Code's plugin manager, or every hook will fire twice.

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
| **25 Zero-Token Python Boosters + 2-Tool Stdio MCP Server** (includes `autofix`, `codemod`, `precommit`, `sandbox`, `evict`, `hooks`, `hook-bridge`, `bandit`, `brief`, `graph-daemon`, `nervous`, `telemetry`, `replay`, `auto-refine`, `inkling-jobs`, `inkling-triage`) | - | Yes | Yes |
| **AEP Capability-Lattice Policy Firewall** (`shadibrain aep build\|admit\|allow\|switch\|probe\|tail`, fail-closed + redacted journal) | Opt-in | Opt-in | Yes |
| **Static Security Scanner & Rule Packs** (`shadibrain scan`, SARIF 2.1.0, `rules/astgrep/`, `rules/semgrep/`) | Yes | Yes | Yes |
| Autonomous Build-Worker **Go-Gate** (blocks edits until explicit go-word) | - | - | Yes |
| **Dynamic Subagent Skill Matcher** + **Bounded Cross-Session Ledger** | - | - | Yes |

### Opt-In Presets (All OFF by Default)

Core stays pure engineering. Toggle opinionated workflows only if you want them (`--preset concise-ste,obsidian-vault`):

- **`concise-ste`**: Concise Simplified Technical English discipline + optional `U+2014` em-dash gate.
- **`obsidian-vault`**: Connects any user-configured Markdown/Obsidian folder (`SHADIBRAIN_VAULT`) to the zero-token hybrid BM25 + vector RRF memory engine.

---

## Execution Architecture

<p align="center">
  <img src="docs/assets/diagram-architecture.svg" alt="shadibrain deterministic execution pipeline" width="100%">
</p>

---

## 10-Track Reproducible Benchmarks (9 Offline + Live Claude Code A/B)

Tracks 1-9 measured live (`win32/x64`, Node `v26.13.1`, Python `3.11.15`, 16 CPUs) via `npx shadibrain bench --svg` ([`bench/results/latest.json`](bench/results/latest.json)). Track 10 measured live via hermetic `claude -p --output-format json` A/B runs on `claude-sonnet-5-5` across 10 synthetic coding tasks ([`bench/results/e2e-traces.json`](bench/results/e2e-traces.json)); see the Track 10 confound note below.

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

| Track | Benchmark | Measured Result | Notes |
| :--- | :--- | :--- | :--- |
| **1** | **Context Injection Budget** | Example `8,347`-tok fixture vs shadibrain **`652` tok** std / **`432` tok** min | Compares two fixtures; installing shadibrain does not shrink your `CLAUDE.md` (`shadibrain budget` audits it so you can trim it) |
| **2** | **Prompt-Cache Economics** | Byte-stable `true` \| `$6.25` -> `$0.31` (**-95.0%**) | Detects volatile SessionStart hooks that bust prompt caching (modeled 25k prefix, 100 turns, Sonnet 5.5 `$2.50`/`$0.10` MTok) |
| **3** | **Bash/PS Firewall (104 Vectors)** | **104/104 exact (100%)**, `0` FP, **`0.013 ms` p95** | Sustained **393,103 cmds/sec** across 7 threat classes (does not scan Bash commands for secrets) |
| **4** | **DLP Secret Scanner + 1 MB Scan** | **13/13 caught (100%)**, `0` FP, **`7.28 ms` / 1 MB** | **137.4 MB/s** linear-time scan on 1 MB test input (`Write`/`Edit`/`MultiEdit` hook + opt-in `precommit`) |
| **5** | **25 Zero-Token Boosters (Core + Scale)** | `0.645 ms` 1k-sym query \| **100% Recall@3** (5/5 probes, `0.59 ms`) | **99.9% offload**, `5.615 ms` AST codemod, `0.035 ms` sandbox slop, `0.235 ms` hook-bridge DLP, `0.129 ms` evictor prune (-91.4%), `0.371 ms` bandit, `0.022 ms` triage; Recall@3 uses the frozen 10-guide fixture in `bench/recall-docs/` |
| **6** | **Live MCP Protocol Footprint** | **2 tools = 245 tokens** schema overhead | Multiplexes all 25 engines through 2 JSON-RPC tools (`<350` ceiling); `144.1 ms` 3-call live stdio round-trip |
| **7** | **Rule-Checker Fixture Self-Test** | **12/12 pairs matched**, `0` mismatches, `0` ties | Verifies `bench/grade.js` against 12 hand-written good/bad text fixtures in `bench/fixtures/` (checker self-test, not a model benchmark) |
| **8** | **Atomic Ledger & Lockfile Stress** | **50 locked writes in `57.8 ms`** (**865 ops/s**) | `0` secret leaks, `1,497 / 1,500` cap verified |
| **9** | **Core Harness & AST Code Graph** | **1,249 nodes / 6,357 edges** (`72.99 ms` build, `29.17 ms` incr, `8.483 ms` BFS) | `refine` full tamper-checked cycle **`21.36 ms`**; `pm-manual` **`0.0051 ms/op`** |
| **10** | **Live 10-Task Claude Code A/B** | **`$0.6314` -> `$0.5039` (-20.2%)** \| **10/10 pass** (`claude-sonnet-5-5`) | **Confound:** control arm had an ~8,000-char repeated `CLAUDE.md` ("carefully inspect every file") vs a 2-line `CLAUDE.md` in the shadibrain arm, so `-20.2%` (`~$0.013`/task, 5 turns/task) mostly measures `CLAUDE.md` size, not hooks/MCP alone |

**Measured cost vs heavy-session estimate:**
- **Measured live A/B (Track 10):** `$0.6314` -> `$0.5039` across 10 short synthetic tasks (`~$0.013` saved per task, ~5 turns each) on `claude-sonnet-5-5`, with the `CLAUDE.md` size confound noted above.
- **Heavy-session estimate (`bench/cost-estimate.js`):** An illustrative 100-request session (1 full-repo discovery pass `159,477 -> 313` tokens, 20,000 history tokens compacted once by the evictor, output tokens unchanged, Claude list prices checked 2026-12-16):
  - **Shadibrain by itself (`CLAUDE.md` unchanged; `+245` MCP schema tokens/request counted as a cost):** **$0.35** per heavy session on `claude-sonnet-5-5` with prompt caching (**$0.31** uncached), and **$0.70** on `claude-opus-5-5` (**$0.61** uncached).
  - **Conditional, if you also trim `CLAUDE.md` as `shadibrain budget` suggests (example `8,347 -> 652` token fixture; MCP schema counted once inside `652`):** **$0.45** per heavy session on `claude-sonnet-5-5` with prompt caching (**$1.89** uncached), and **$0.90** on `claude-opus-5-5` (**$3.79** uncached).
  See [method and assumptions](docs/guides/BENCHMARKS.md#dollar-estimate-per-session).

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
shadibrain scan [target] [--format text|json|sarif] [--out FILE] [--no-astgrep] [--semgrep]  # Static security + SARIF scan
shadibrain aep <build|admit|allow|switch|probe|tail> [args...]  # AEP capability-lattice firewall & audit journal
shadibrain boost <index|query|blast|pack|contracts|memory|loop|cache-audit|skills|autofix|codemod|precommit|sandbox|evict|hook-bridge|hooks|bandit|brief|graph-daemon|nervous|telemetry|replay|auto-refine|inkling-jobs|inkling-triage> [args...]
shadibrain mcp                                     # Launch the 245-token JSON-RPC 2.0 stdio MCP server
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
- [Agent Execution Policy (AEP) Lattice Firewall Guide](docs/guides/AEP_POLICY.md)
- [Static Security & AST Rules (`shadibrain scan` + SARIF)](docs/guides/STATIC_SECURITY.md)
- [Zero-Token Boosters, Local AST Graph & MCP Server Reference](docs/guides/BOOSTERS.md)
- [Token-Saver Compression Engine & MCP One-Owner Router](docs/guides/TOKEN_SAVER.md)
- [Modular Skill Packs & Blood Toolchain (`blood-browser` + `bloodbag`)](docs/guides/SKILL_PACKS.md)
- [Antigravity Adapter Guide](docs/guides/ADAPTER_ANTIGRAVITY.md)
- [Coordinator Mode & Worker Handoff Protocol](docs/guides/COORDINATOR_MODE.md)
- [Optional Inkling Local Job Queue & Triage Guide](docs/guides/INKLING.md)
- [Opt-In Presets Guide](docs/guides/PRESETS.md)
- [Full 10-Track Benchmarks & Statistical Methodology](docs/guides/BENCHMARKS.md)
- [Live 10-Issue Claude Code A/B Trace Harness](docs/guides/LIVE_TRACES.md)
- [Community Host Adapters (Antigravity, Cursor, Codex, Generic MCP)](docs/guides/COMMUNITY_ADAPTERS.md)
- [Security Policy & Threat Model](SECURITY.md)
- [Interactive Benchmark & Architecture Site](https://shadsks.github.io/shadibrain/)

---

## License

[MIT](LICENSE)
