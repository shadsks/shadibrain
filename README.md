<p align="center">
  <img src="docs/assets/shadibrain-logo.jpg" alt="shadibrain official logo" width="240" style="border-radius: 6px;">
</p>

<h1 align="center">shadibrain</h1>

<p align="center">
  <strong>the deterministic harness, shell firewall, token-budget auditor &amp; zero-token local booster stack for claude code</strong>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-1A1716?style=flat-square" alt="MIT License"></a>
  <a href="docs/guides/BENCHMARKS.md"><img src="https://img.shields.io/badge/tests-115%20passing-495D3E?style=flat-square" alt="Tests Passing"></a>
  <img src="https://img.shields.io/badge/firewall-104%2F104%20(416k%20cmds%2Fs)-495D3E?style=flat-square" alt="Bash Firewall">
  <img src="https://img.shields.io/badge/runtime%20deps-0%20npm%20%7C%200%20pip-9E4F46?style=flat-square" alt="Zero Dependencies">
  <a href="https://shadsks.github.io/shadibrain/"><img src="https://img.shields.io/badge/site-shadsks.github.io%2Fshadibrain-1A1716?style=flat-square" alt="GitHub Pages"></a>
</p>

<p align="center">
  <img src="docs/assets/hero-banner.svg" alt="shadibrain telemetry overview" width="100%">
</p>

**shadibrain** is a zero-dependency deterministic harness, POSIX/PowerShell firewall, context-budget auditor, and 8-engine zero-token local booster stack built **Claude Code first** (with a 206-token stdio MCP server and community adapters for Antigravity, Cursor, Codex, and Windsurf).

Stop praying your coding agent obeys 10,000 tokens of prose warnings in `CLAUDE.md`. **shadibrain** moves destructive-command defense, secret prevention, retry-loop breaking, prompt-cache audits, and codebase discovery into **sub-millisecond local hooks and zero-token SQLite/AST engines**.

---

## Why Engineers Wire `shadibrain` Into Their Setup

| Failure Mode in Typical Agent Setups | Deterministic `shadibrain` Fix | Measured Result (`shadibrain bench`) |
| :--- | :--- | :--- |
| **SessionStart context bloat** (`CLAUDE.md` + plugins burning 8k+ tokens/turn) | `budget.js` audits `@import` chains + unconditional rules; `skill-router.js` caps hooks at `9,500` chars | **-92.2%** context (`8,347` -> `652` est. tokens; **-94.8%** minimal) |
| **MCP tool-schema tax** (5-6 MCP servers adding 48 verbose tools = ~11,200 tokens) | `sb_mcp_server.py` exposes all 8 engines behind 2 compact JSON-RPC tools | **-98.2%** MCP schema tax (**206 tokens** total) |
| **Bypassable shell deny globs** (`sh -c "rm -rf /"`, `env -iS`, `$'\x2f'`, `git --no-pager push -f`) | `bash-guard.js` runs a full POSIX/PowerShell lexer with wrapper unwrapping + 26 interactive `ask` families | **104/104 exact (100%)**, `0` FP, **`0.013 ms` p95** (**416,860 cmds/s**) |
| **Accidental hardcoded secret writes** (AWS, GitHub PATs, private keys, JWTs, Stripe, URL creds) | 15-pattern ReDoS-free DLP scanner blocks writes on `PreToolUse` & redacts ledgers | **13/13 caught (100%)**, `0` FP, **139.1 MB/s** (`7.19 ms` / 1 MB) |
| **Expensive blind repo greps & retry loops** (36k-token reads + 15x identical error loops) | 8 local Python 3.11+ stdlib engines (FTS5 symbols, AST+git blast, `<=1.2k` pack, RRF memory, loop breaker) | **99.5% discovery offload** | `0.263 ms` 1k-symbol query | **100% Recall@3** (`0.52 ms`) |
| **Silent prompt-cache busting** (volatile timestamps in hooks multiplying API bills 10x) | `cache-guard` verifies 2x byte-identical SessionStart stdout in `shadibrain doctor` | **-91.0%** 100-turn cache cost (`$9.38` -> `$0.84`) |
| **Opinionated lock-in & hardcoded paths** (forced style rules & fragile edits) | Modular profiles (`minimal`, `standard`, `full`), opt-in presets (OFF by default), automatic backup + `--uninstall` | **Zero friction, 1-command rollback** |

---

## 30-Second Quickstart

Zero `npm install`. Zero `pip install`. Preview every single change before touching `~/.claude/settings.json`:

```bash
git clone https://github.com/shadsks/shadibrain.git
cd shadibrain

# 1. Dry-run preview (touches zero files)
node bin/shadibrain.js init --profile standard --dry-run --yes

# 2. Wire into Claude Code (interactive wizard, creates automatic timestamped backup)
node bin/shadibrain.js init

# 3. Verify health, hooks, prompt-cache determinism, and token budget
node bin/shadibrain.js doctor
node bin/shadibrain.js budget

# 4. Run the full 8-track benchmark suite on your own machine
node bin/shadibrain.js bench
```

Cleanly remove every `shadibrain` hook and MCP entry anytime (preserving all of your other Claude Code settings):

```bash
node bin/shadibrain.js init --uninstall
```

---

## Modular Profiles & Opt-In Presets

| Capability | `minimal` | `standard` (Recommended) | `full` |
| :--- | :---: | :---: | :---: |
| PreToolUse **Bash & PowerShell Firewall** (104-vector lexer + 26 ask families) | Yes | Yes | Yes |
| PreToolUse **15-Pattern DLP Secret Write Blocker** (139 MB/s) | Yes | Yes | Yes |
| **Context Injection Budget Auditor** (`shadibrain budget`) | Yes | Yes | Yes |
| SubagentStop **Verification Gate** (`Verified:` check) | Yes | Yes | Yes |
| Prompt-Cache-Safe **SessionStart Router** + **Cache Guard** | Yes | Yes | Yes |
| PostToolUse **Bounded Lint & Secret Gate** (DLP + Ruff/Biome) | - | Yes | Yes |
| PostToolUse **Runaway Loop Circuit Breaker** (warn @ 3x, block @ 4x) | - | Yes | Yes |
| **8 Zero-Token Python Boosters + 206-Token Stdio MCP Server** | - | Yes | Yes |
| Autonomous Build-Worker **Go-Gate** (blocks edits until explicit user go-word) | - | - | Yes |
| **Dynamic Subagent Skill Matcher** + **Bounded Cross-Session Ledger** | - | - | Yes |

### Opt-In Presets (All OFF by Default)

Core stays pure engineering. Enable opinionated workflows only if you want them (`--preset design-unslop,concise-ste,obsidian-vault`):

- **`design-unslop`**: Enforces the 4-line pre-flight gate and blocks generic AI-slop fonts, gradient text, and emoji icons on UI writes.
- **`concise-ste`**: Concise Simplified Technical English discipline + optional `U+2014` em-dash gate.
- **`obsidian-vault`**: Connects any user-configured Markdown/Obsidian folder (`SHADIBRAIN_VAULT`) to the zero-token hybrid BM25 + vector RRF memory engine.

---

## Execution Architecture

![shadibrain execution pipeline](docs/assets/architecture.svg)

---

## 8-Track Reproducible Benchmarks

All figures below were measured live (`win32/x64`, Node `v26.13.1`, Python `3.11.15`, 16 CPUs) via `node bin/shadibrain.js bench --svg` and stored in [`bench/results/latest.json`](bench/results/latest.json).

<p align="center">
  <img src="docs/assets/bench-savings.svg" alt="shadibrain session and MCP token budget chart" width="49%">
  <img src="docs/assets/bench-latency.svg" alt="shadibrain in-process firewall and booster latency chart" width="49%">
</p>
<p align="center">
  <img src="docs/assets/bench-security.svg" alt="shadibrain 104-vector adversarial firewall matrix" width="49%">
  <img src="docs/assets/bench-economics.svg" alt="shadibrain 100-turn session and prompt-cache economics chart" width="49%">
</p>

| Track | Benchmark | Real Measured Result | Key Takeaway |
| :--- | :--- | :--- | :--- |
| **1** | **Context Injection Budget** | `8,347` -> `652` est. tokens (**-92.2%** std / **-94.8%** min) | Saves **769,500 tokens** per 100-turn session |
| **2** | **Prompt-Cache Economics** | Byte-stable `true` | `$9.38` -> `$0.84` (**-91.0%**) | Prevents 10x cache-bust billing multipliers |
| **3** | **Bash/PS Firewall (104 Vectors)** | **104/104 exact (100%)**, `0` FP, **`0.013 ms` p95** | Sustained **416,860 cmds/sec** across 7 threat classes |
| **4** | **DLP Secret Scanner + 1 MB Scan** | **13/13 caught (100%)**, `0` FP, **`7.19 ms` / 1 MB** | **139.1 MB/s** ReDoS-free throughput |
| **5** | **8 Zero-Token Boosters (Core + Scale)** | `0.263 ms` 1k-symbol query | **100% Recall@3** (`0.52 ms`) | **99.5% discovery token offload**, `0.079 ms` contract diff |
| **6** | **Live MCP Protocol & Schema Tax** | **2 tools = 206 tokens** vs 48 tools (`11,200` tok) | **-98.2% MCP schema tax**, `142.3 ms` 3-call JSON-RPC RT |
| **7** | **Blind Behavioral Sign Test** | **12/12 wins**, `0` losses, `0` ties | Exact two-sided **`p = 0.000488`** (significant) |
| **8** | **Atomic Ledger & Lockfile Stress** | **50 locked writes in `49.6 ms`** (**1,008 ops/s**) | `0` secret leaks, `1,497 / 1,500` cap verified |

---

## CLI Reference

```bash
shadibrain init [--profile minimal|standard|full] [--preset list] [--vault path] [--dry-run] [--yes] [--uninstall]
shadibrain doctor [--json]                   # Health, hook wiring, prompt-cache determinism & budget audit
shadibrain budget [--json]                   # Unconditional CLAUDE.md + rules + hook injection breakdown
shadibrain bench [--json] [--svg]            # Run all 8 reproducible tracks & regenerate 4 XML-safe SVGs
shadibrain check-bash "<cmd>" [--powershell] # Test any shell command against the Bash/PowerShell Firewall
shadibrain boost <index|query|blast|pack|contracts|memory|loop|cache-audit|skills> [args...]
shadibrain mcp                               # Launch the 206-token JSON-RPC 2.0 stdio MCP server
shadibrain route <plan|audit|build|tests|search|small-edit>
shadibrain ledger <list|set|inject>          # Manage per-project DLP-redacted task ledger
```

---

## Engineering Guides

- [Quickstart & Rollback Guide](docs/guides/QUICKSTART.md)
- [Architecture & Prompt-Cache Deep Dive](docs/guides/ARCHITECTURE.md)
- [Bash & PowerShell Firewall Specification](docs/guides/BASH_GUARD.md)
- [Zero-Token Boosters & MCP Server Reference](docs/guides/BOOSTERS.md)
- [Opt-In Presets Guide](docs/guides/PRESETS.md)
- [Full 8-Track Benchmarks & Statistical Methodology](docs/guides/BENCHMARKS.md)
- [Community Host Adapters (Antigravity, Cursor, Codex, Generic MCP)](docs/guides/COMMUNITY_ADAPTERS.md)
- [Security Policy & Threat Model](SECURITY.md)
- [Interactive Benchmark & Architecture Site](https://shadsks.github.io/shadibrain/)

---

## License

[MIT](LICENSE)
