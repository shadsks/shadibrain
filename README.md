<p align="center">
  <img src="docs/assets/shadibrain-logo.jpg" alt="shadibrain official logo" width="220">
</p>

<h1 align="center">shadibrain</h1>

<p align="center">
  <strong>Deterministic safety firewall, Rust + Blood native engine, and 25 zero-token boosters for AI coding agents.</strong>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-1A1716?style=flat-square" alt="MIT License"></a>
  <a href="https://github.com/shadsks/shadibrain/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/shadsks/shadibrain/ci.yml?style=flat-square&color=495D3E&label=3-OS%20CI" alt="3-OS CI"></a>
  <a href="https://www.npmjs.com/package/shadibrain"><img src="https://img.shields.io/npm/v/shadibrain?style=flat-square&color=9E4F46&label=npm" alt="npm version"></a>
  <img src="https://img.shields.io/badge/rust%20%2B%20blood-shadibrain--engine%202.0-1A1716?style=flat-square" alt="Rust + Blood Engine">
  <img src="https://img.shields.io/badge/hosts-7%20AI%20IDEs-495D3E?style=flat-square" alt="7 Coding Agent Hosts">
  <img src="https://img.shields.io/badge/runtime%20deps-0%20npm%20%7C%200%20pip-1A1716?style=flat-square" alt="Zero Runtime Dependencies">
  <a href="https://shadsks.github.io/shadibrain/"><img src="https://img.shields.io/badge/docs-shadsks.github.io%2Fshadibrain-9E4F46?style=flat-square" alt="GitHub Pages"></a>
</p>

<p align="center">
  <img src="docs/assets/telemetry-strip.svg" alt="shadibrain live v2.0 benchmark telemetry" width="100%">
</p>

AI coding agents burn tokens re-reading entire repositories, leak API keys into files, loop on identical errors, and execute destructive shell commands.

**shadibrain v2.0** stops all four locally before they hit your disk or your API bill. It fuses a **sub-millisecond Rust + Blood native engine**, an **AEP capability-lattice firewall**, a **104-vector Bash/PowerShell guard**, a **15-pattern DLP secret blocker**, **Token-Saver CLI compression**, and **25 zero-token local code engines** behind a single **245-token 2-tool MCP server** with **zero runtime dependencies**.

---

## 30-Second Quickstart

```bash
# 1. Wire into Claude Code (interactive wizard + automatic timestamped backup)
npx shadibrain init

# 2. Verify hooks, prompt-cache determinism, and token budget
npx shadibrain doctor
npx shadibrain doctor --install   # optional: auto-provision rtk, ast-grep, semgrep, blood-browser
npx shadibrain budget

# 3. Optional. For a local npm install, build the bundled sources. No native binary ships.
cargo build --release --locked --manifest-path node_modules/shadibrain/engine/Cargo.toml
```

Preview without touching any files (`--dry-run`) or remove every hook cleanly anytime (`npx shadibrain init --uninstall`).

---

## Why Developers Use shadibrain

| Failure Mode | Deterministic Local Fix | Measured v2.0 Result |
| :--- | :--- | :--- |
| **Destructive shell commands** (`sh -c "rm -rf /"`, `env -iS`, `$'\x2f'`, PowerShell `-EncodedCommand`) | POSIX/PowerShell lexer + wrapper unwrapper + 26 interactive `ask` families (`bash-guard.js` & `engine/src/guards.rs`) | **104/104 exact (100%)**, `0` FP, **`0.014 ms` p95** (`425,132 cmds/s`) |
| **Leaked credentials & API keys** (AWS, GitHub PATs, private keys, JWTs, Stripe, URL creds) | 15-pattern DLP scanner on `Write`/`Edit`/`MultiEdit`, opt-in `precommit` git gate, and `shadibrain scan` SARIF 2.1.0 | **13/13 caught (100%)**, `0` FP, **`155.1 MB/s`** (`6.45 ms` / 1 MB) |
| **Unbounded tool permissions** (path traversal, symlink escapes, unsafe mutations) | Fail-closed **AEP Capability-Lattice Firewall** (`aep-admit.js` & `engine/src/policy.rs`) with TTL grants and redacted audit journal | **4/4 exact**, **`0.033 ms` p95** (`0.022 ms` p50) |
| **Blind repo greps & retry loops** (177k-token full reads + repeated failing edits) | **25 zero-token local Python 3.11+ engines** + local AST code graph + loop circuit breaker + Token-Saver CLI compressor | **99.9% discovery offload**, **`0.276 ms`** 1k-sym query, **100% Recall@3** |
| **MCP schema & SessionStart bloat** (11k+ tokens of tool schemas & volatile hooks) | **2-tool stdio MCP multiplexer** (`sb_mcp_server.py` / `engine/src/mcp.rs`) + One-Owner MCP Router + Cache Guard | **245 tok MCP schema**, **652 tok std footprint**, **`-95%`** cache bill (`$6.25 -> $0.31`) |
| **Host lock-in** (rewrite hooks for every IDE) | Native adapters for **7 coding agent hosts** + portable `shadibrain hosts` detector + reversible `--uninstall` | **7 hosts**, **0 npm / 0 pip deps**, **3-OS CI verified** |

---

## Rust + Blood Native Engine (`engine/`)

For sub-millisecond native execution with zero interpreter startup overhead, `shadibrain v2.0` ships **`shadibrain-engine`** (`engine/`, Rust 2021) fused with **11 Blood policy modules** (`engine/policies/*.bl`) and the **Blood** zero-token local toolchain:

- **19 Native Rust Modules in One LTO-Stripped Binary**: `aep.rs` (fail-closed AEP capability-lattice firewall), `bash_firewall.rs` (hard-deny + PowerShell EncodedCommand firewall), `sarif_scan.rs` (DLP secret scanner + SARIF 2.1.0 builder), `v11_hotpath.rs` + `catalog.rs` (760-engine hotpath & Blood `bgrep` bridge), `guards.rs`, `policy.rs`, `db.rs` (bundled SQLite WAL), `loop_breaker.rs`, `bandit.rs` (UCB1/Thompson model router), `router.rs` (health-aware failover), `ledger.rs`, `lifecycle.rs`, `intel.rs`, `statusline.rs`, `telemetry.rs`, `mcp.rs` + `mcp_proxy.rs` (native stdio JSON-RPC 2.0 MCP server & proxy), and `main.rs`.
- **11 Blood Policy Modules (`engine/policies/*.bl`)**: Pure, effect-sandboxed Blood policies (`approval_gate.bl`, `bash_safety.bl`, `budget_governor.bl`, `design_unslop.bl`, `loop_breaker.bl`, `post_tool_audit.bl`, `prompt_hygiene.bl`, `quota_shield.bl`, `session_boot.bl`, `shadow_sandbox.bl`, `statusline.bl`) with automatic deterministic Rust fallback.
- **26 Native Rust Unit Tests** passing in `0.03s` on Linux, macOS, and Windows (`cd engine && cargo test`), bridged to the CLI via [`src/core/engine-bridge.js`](src/core/engine-bridge.js).
- **Blood Toolchain Integration**: Pairs natively with **`blood-browser`** (sole browser automation engine) and **`bloodbag`** (`bgrep`, `bfd`, `bjq`, `bawk`, `bcsv`, `btoml`, `bdiff`, `markitdown`, `bloodwall`) via the modular Skill Packs (`skills/registry.json`) and One-Owner MCP Router (`src/mcp/mcp-router.js`).

---

## 7 Coding Agent Hosts Supported

| Host | Adapter Path | Capabilities |
| :--- | :--- | :--- |
| **Claude Code** | `npx shadibrain init` or `.claude-plugin/plugin.json` | Full hooks (`PreToolUse`, `PostToolUse`, `SessionStart`, `SubagentStop`), AEP, 2-tool MCP, statusline |
| **Antigravity** | `adapters/antigravity/` | Native plugin manifest, lifecycle hooks, MCP template, Coordinator Mode |
| **Cursor** | `adapters/cursor/` | Workspace rules, MCP bridge, bash/DLP guard wiring |
| **OpenCode** | `adapters/opencode/` | Native hook & MCP config adapter |
| **Hermes** | `adapters/hermes/` | Agent policy & zero-token tool bridge |
| **Qoder** | `adapters/qoder/` | IDE rule & MCP integration |
| **Generic `AGENTS.md`** | `adapters/generic/` | Portable rules + CLI/MCP setup for any agent host |

Run `npx shadibrain hosts` to auto-detect installed hosts on your machine.

---

## Execution Architecture

<p align="center">
  <img src="docs/assets/diagram-architecture.svg" alt="shadibrain deterministic execution pipeline" width="100%">
</p>

---

## Reproducible v2.0 Benchmarks (10 Tracks)

All 10 tracks run offline on your machine in seconds via `npx shadibrain bench --svg --assert-budget` ([`bench/results/latest.json`](bench/results/latest.json), measured on `win32/x64`, Node `v26.13.1`, Python `3.11.15`, 16 CPUs).

<p align="center">
  <img src="docs/assets/chart-budget.svg" alt="shadibrain session and MCP token budget chart" width="100%">
</p>

<p align="center">
  <img src="docs/assets/chart-latency.svg" alt="shadibrain firewall, AEP, and zero-token engine latency chart" width="100%">
</p>

<p align="center">
  <img src="docs/assets/chart-security.svg" alt="shadibrain 104-vector adversarial firewall matrix" width="100%">
</p>

<p align="center">
  <img src="docs/assets/chart-economics.svg" alt="shadibrain 100-turn session and prompt-cache economics chart" width="100%">
</p>

| Track | Benchmark | Measured v2.0 Result | Notes |
| :--- | :--- | :--- | :--- |
| **1** | **Context Injection Budget** | Example `8,347`-tok fixture vs shadibrain **`652` tok** std / **`432` tok** min | Enforces `<700` tok standard ceiling; `shadibrain budget` audits your `CLAUDE.md` |
| **2** | **Prompt-Cache Economics** | Byte-stable `true` \| `$6.25` -> `$0.31` (**-95.0%**) | Detects volatile SessionStart hooks that bust prompt caching (25k prefix, 100 turns) |
| **3** | **Bash/PS Firewall (104 Vectors)** | **104/104 exact (100%)**, `0` FP, **`0.015 ms` p95** | Sustained **430,813 cmds/sec** across 7 threat & evasion classes |
| **4** | **DLP Secret Scanner + 1 MB Scan** | **13/13 caught (100%)**, `0` FP, **`7.13 ms` / 1 MB** | **140.3 MB/s** linear-time scan (`Write`/`Edit`/`MultiEdit` + `precommit` + `scan`) |
| **5** | **25 Zero-Token Boosters** | **`0.27 ms`** 1k-sym query \| **100% Recall@3** (`0.48 ms`) | **99.9% offload**, `0.218 ms` hook-bridge DLP, `0.13 ms` evictor, `0.371 ms` bandit, `0.022 ms` triage |
| **6** | **Live MCP Protocol Footprint** | **2 tools = 245 tokens** schema overhead | Multiplexes all 25 engines (`<350` ceiling); `122.4 ms` live 3-call stdio round-trip |
| **7** | **Rule-Checker Fixture Self-Test** | **12/12 pairs matched**, `0` mismatches, `0` ties | Verifies `bench/grade.js` against 12 deterministic good/bad fixtures |
| **8** | **Atomic Ledger & Lockfile Stress** | **50 locked writes in `52.8 ms`** (**947 ops/s**) | `0` secret leaks, `1,497 / 1,500` char cap verified |
| **9** | **Core Harness & AST Code Graph** | **1,412 nodes / 7,623 edges** (`70.52 ms` build, `25.33 ms` incr, `6.522 ms` BFS) | `refine` tamper-checked cycle **`17.19 ms`**; `pm-manual` **`0.0032 ms/op`** |
| **10** | **AEP Admission Gate** | **4/4 exact**, **`0.031 ms` p95** (`0.022 ms` p50, `0.043 ms` p99) | 200-sample fail-closed capability-lattice admission check |

---

## Modular Profiles & Opt-In Presets

| Capability | `minimal` | `standard` (Recommended) | `full` |
| :--- | :---: | :---: | :---: |
| PreToolUse **Bash & PowerShell Firewall** (104-vector lexer + 26 ask families) | Yes | Yes | Yes |
| PreToolUse **15-Pattern DLP Secret Write Blocker** | Yes | Yes | Yes |
| **Context Budget Auditor**, **Cache Guard**, **Statusline**, **AST Graph**, **Refine**, **Precommit** | Yes | Yes | Yes |
| **Static Security Scanner & Rule Packs** (`shadibrain scan`, SARIF 2.1.0, `ast-grep`, `semgrep`) | Yes | Yes | Yes |
| PostToolUse **Bounded Lint Gate** & **Runaway Loop Circuit Breaker** | - | Yes | Yes |
| **25 Zero-Token Python Boosters** + **245-Token 2-Tool Stdio MCP Server** | - | Yes | Yes |
| **AEP Capability-Lattice Policy Firewall** (`shadibrain aep ...`, fail-closed + audit journal) | Opt-in | Opt-in | Yes |
| **Coordinator Mode**, **Go-Gate**, **Dynamic Skill Matcher** & **Cross-Session Ledger** | - | - | Yes |

Opt-in presets (OFF by default, toggle via `--preset concise-ste,obsidian-vault`):
- **`concise-ste`**: Concise Simplified Technical English discipline + optional `U+2014` em-dash gate.
- **`obsidian-vault`**: Connects any local Markdown/Obsidian folder (`SHADIBRAIN_VAULT`) to the hybrid BM25 + vector RRF memory engine.

---

## Install Options

Requires Node.js 18+ (and Python 3.11+ for `standard`/`full` boosters; Rust 1.75+ only if compiling `engine/`).

> **Important:** Use **either** `npx shadibrain init` **or** the Claude Code plugin (`--plugin-dir`), not both, so hooks do not register twice.

```bash
# Option A: CLI Installer (recommended, creates timestamped backup)
npx shadibrain init --profile standard --yes

# Option B: Claude Code Plugin
git clone https://github.com/shadsks/shadibrain.git
claude --plugin-dir ./shadibrain
```

---

## CLI Reference

```bash
shadibrain init [--profile minimal|standard|full] [--preset list] [--dry-run] [--yes] [--uninstall]
shadibrain doctor [--json]                         # Health, hook wiring, cache determinism & budget
shadibrain budget [--json]                         # Unconditional CLAUDE.md + rules + hook token audit
shadibrain hosts [--json]                          # Detect installed AI coding agent hosts (7 supported)
shadibrain coordinator <status|handoff|relay>      # Coordinator state machine & worker handoff validator
shadibrain aep <build|admit|allow|switch|probe|tail>  # AEP capability-lattice firewall & audit journal
shadibrain scan [target] [--format text|json|sarif] [--out FILE] [--no-astgrep] [--semgrep]
shadibrain check-bash "<cmd>" [--powershell]       # Test any command against the Bash/PowerShell Firewall
shadibrain graph <build|update|query|path|explain|stats> [--cwd DIR] [--json]
shadibrain refine <apply|list|index|promote|rollback|show>
shadibrain precommit <install|uninstall|check> [repoPath]
shadibrain bench [--json] [--svg] [--assert-budget] # Run all 10 offline tracks & regenerate SVGs
shadibrain boost <index|query|blast|pack|contracts|memory|loop|autofix|codemod|sandbox|evict|bandit|brief|...>
shadibrain mcp                                     # Launch the 245-token JSON-RPC 2.0 stdio MCP server
shadibrain route <plan|audit|build|tests|search|small-edit>
shadibrain ledger <list|set|inject>                # Manage per-project DLP-redacted task ledger
```

---

## Engineering Guides

- [Quickstart & Rollback Guide](docs/guides/QUICKSTART.md)
- [Architecture & Prompt-Cache Deep Dive](docs/guides/ARCHITECTURE.md)
- [Bash & PowerShell Firewall Specification](docs/guides/BASH_GUARD.md)
- [Agent Execution Policy (AEP) Lattice Firewall Guide](docs/guides/AEP_POLICY.md)
- [Static Security & AST Rules (`shadibrain scan` + SARIF)](docs/guides/STATIC_SECURITY.md)
- [Zero-Token Boosters, Local AST Graph & MCP Server Reference](docs/guides/BOOSTERS.md)
- [Token-Saver Compression Engine & MCP One-Owner Router](docs/guides/TOKEN_SAVER.md)
- [Modular Skill Packs & Blood Toolchain (`blood-browser` + `bloodbag`)](docs/guides/SKILL_PACKS.md)
- [Antigravity Adapter Guide](docs/guides/ADAPTER_ANTIGRAVITY.md)
- [Coordinator Mode & Worker Handoff Protocol](docs/guides/COORDINATOR_MODE.md)
- [CLI Workflows: `suggest` & `pm-manual`](docs/guides/CLI_WORKFLOWS.md)
- [Migration Guide (Legacy `~/.claude` / `claude-mem` / `mem0` -> shadibrain)](docs/guides/MIGRATION.md)
- [Optional Inkling Local Job Queue & Triage Guide](docs/guides/INKLING.md)
- [Opt-In Presets Guide](docs/guides/PRESETS.md)
- [Full 10-Track Benchmarks & Statistical Methodology](docs/guides/BENCHMARKS.md)
- [Community Host Adapters (Antigravity, Cursor, OpenCode, Hermes, Qoder, Generic)](docs/guides/COMMUNITY_ADAPTERS.md)
- [Security Policy & Threat Model](SECURITY.md)
- [Interactive Benchmark & Architecture Site](https://shadsks.github.io/shadibrain/)

---

## License

[MIT](LICENSE)
