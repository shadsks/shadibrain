<p align="center">
  <img src="docs/assets/hero-banner.svg" alt="shadibrain: Deterministic Harness, Shell Firewall & Zero-Token Booster Stack for Claude Code" width="100%">
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-17191C?style=flat-square" alt="MIT License"></a>
  <a href="docs/guides/BENCHMARKS.md"><img src="https://img.shields.io/badge/tests-114%20passing-1E6B52?style=flat-square" alt="Tests Passing"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D18-1E6B52?style=flat-square" alt="Node 18+">
  <img src="https://img.shields.io/badge/python-3.11%2B%20(optional)-17191C?style=flat-square" alt="Python 3.11+">
  <img src="https://img.shields.io/badge/runtime%20deps-0%20npm%20%7C%200%20pip-C84B31?style=flat-square" alt="Zero Dependencies">
  <a href="https://shadsks.github.io/shadibrain/"><img src="https://img.shields.io/badge/docs-GitHub%20Pages-17191C?style=flat-square" alt="Interactive Docs"></a>
</p>

**shadibrain** is a zero-dependency deterministic harness, shell firewall, context-budget auditor, and local zero-token booster stack built **Claude Code first** (with MCP & community adapters for Antigravity, Cursor, Codex, and Windsurf).

Stop hoping your coding agent obeys 10,000 tokens of prose warnings in `CLAUDE.md`. shadibrain moves safety invariants, secret prevention, retry loop breaking, prompt-cache audits, and codebase discovery into **sub-millisecond local hooks and zero-token SQLite/AST engines**.

---

## Why Engineers Wire shadibrain Into Their Setup

| Problem in Typical Agent Setups | How shadibrain Solves It Deterministically | Measured Result |
| :--- | :--- | :--- |
| **System-prompt bloat** (`CLAUDE.md` + plugins burning 8,000+ tokens/session) | `budget.js` audits `@import` chains + unconditional rules; `skill-router.js` enforces a hard `9,500`-char cap; MCP uses a 2-tool ~220-token multiplexer | **-92.2%** session context (`8,347` -> `652` est. tokens) |
| **Bypassable shell deny globs** (`sh -c "rm -rf /"`, `git --no-pager push -f`, `$'\x2f'`) | `bash-guard.js` runs a full POSIX/PowerShell shell lexer with wrapper unwrapping, ANSI-C decoding, hard deny rules, and 26 interactive `ask` families | **100% precision & recall** on 56 vectors (`0` FP, **`0.017 ms` p95**) |
| **Accidental secret writes** (API keys, private keys, JWTs hardcoded into source) | PreToolUse & PostToolUse 15-pattern DLP scanner blocks credentials before disk write or ledger persistence | **100% catch rate** (13/13 families, `0` FP, `0.486 ms`) |
| **Expensive repo discovery & thrashing loops** (blind greps + endless identical retries) | 8 local Python 3.11+ stdlib engines (SQLite FTS5 symbols, AST+git blast radius, `<=1,200`-char context pack, contract drift oracle, RRF memory, loop circuit breaker) | **99.5% discovery token offload** (~80 to 125 ms, **0 cloud tokens**) |
| **Silent prompt-cache busting** (volatile timestamps in hooks multiplying API bills) | `cache-guard` executes SessionStart hooks back-to-back and verifies byte-for-byte determinism | **100% byte-stable** prefix verified in `shadibrain doctor` |
| **Opinionated framework lock-in** (forced style rules & hardcoded personal paths) | Modular profiles (`minimal`, `standard`, `full`) + opt-in presets (`design-unslop`, `concise-ste`, `obsidian-vault` OFF by default) + automatic backup & `--uninstall` | **Zero friction, instant rollback** |

---

## 30-Second Quickstart

Zero `npm install`. Zero `pip install`. Preview everything before touching `~/.claude/settings.json`:

```bash
git clone https://github.com/shadsks/shadibrain.git
cd shadibrain

# 1. Dry-run preview (touches zero files)
node bin/shadibrain.js init --profile standard --dry-run --yes

# 2. Wire into Claude Code (interactive wizard, creates automatic timestamped backup)
node bin/shadibrain.js init

# 3. Verify health, hooks, prompt-cache stability, and token budget
node bin/shadibrain.js doctor
node bin/shadibrain.js budget

# 4. Run the full 5-track benchmark suite on your own machine
node bin/shadibrain.js bench
```

Need to remove shadibrain later? One command cleanly strips only shadibrain hooks & MCP while keeping all of your other Claude Code settings untouched:

```bash
node bin/shadibrain.js init --uninstall
```

---

## Modular Profiles (Start Small, Scale When Ready)

| Capability | `minimal` | `standard` (Recommended) | `full` |
| :--- | :---: | :---: | :---: |
| PreToolUse **Bash & PowerShell Firewall** (lexer + 26 ask families) | Yes | Yes | Yes |
| PreToolUse **15-Pattern DLP Secret Write Blocker** | Yes | Yes | Yes |
| **Context Injection Budget Auditor** (`shadibrain budget`) | Yes | Yes | Yes |
| SubagentStop **Verification Gate** (`Verified:` check) | Yes | Yes | Yes |
| Prompt-Cache-Safe **SessionStart Router** + **Cache Guard** | Yes | Yes | Yes |
| PostToolUse **Bounded Lint & Secret Gate** (DLP + Ruff/Biome) | - | Yes | Yes |
| PostToolUse **Runaway Loop Circuit Breaker** (warn @ 3x, block @ 4x) | - | Yes | Yes |
| **8 Zero-Token Python Boosters + Stdio MCP Server** (~220-tok schema) | - | Yes | Yes |
| Autonomous Build-Worker **Go-Gate** (blocks edits before user go-word) | - | - | Yes |
| **Dynamic Subagent Skill Matcher** + **Bounded Cross-Session Ledger** | - | - | Yes |

### Opt-In Presets (All OFF by Default)

Core stays pure engineering. Toggle opinionated workflows only if you want them (`--preset design-unslop,concise-ste,obsidian-vault`):

- **`design-unslop`**: Enforces the 4-line pre-flight gate and blocks generic AI-slop fonts, gradient text, and emoji UI icons on frontend writes.
- **`concise-ste`**: Concise Simplified Technical English discipline + optional `U+2014` em-dash gate.
- **`obsidian-vault`**: Connects any user-configured Markdown/Obsidian folder (`shadibrain_VAULT`) to the zero-token hybrid BM25 + vector RRF memory engine.

---

## Architecture

![shadibrain Execution Pipeline](docs/assets/architecture.svg)

---

## Real Reproducible Benchmarks

All figures below were measured live on this workstation (`win32/x64`, Node `v26.13.1`, Python `3.11.15`, 16 CPUs) via `node bin/shadibrain.js bench --svg` and stored in [`bench/results/latest.json`](bench/results/latest.json).

<p align="center">
  <img src="docs/assets/bench-savings.svg" alt="Context Injection Budget Savings Chart" width="49%">
  <img src="docs/assets/bench-latency.svg" alt="Measured Hook and Booster Latency Chart" width="49%">
</p>

| Benchmark Track | Key Measured Metric | Command to Reproduce |
| :--- | :--- | :--- |
| **1. Context Budget** | `8,347` -> `652` est. tokens (**-92.2%** standard / **-94.8%** minimal) | `node bin/shadibrain.js bench` |
| **2. Bash/PS Firewall** | **56/56 exact (100%)**, `0` FP, **`0.006 ms` p50 / `0.017 ms` p95** | `npm test` |
| **3. DLP Secret Guard** | **13/13 caught (100%)**, `0` FP on 8 benign snippets (`0.486 ms`) | `node bin/shadibrain.js bench` |
| **4. Zero-Token Boosters** | `query` `81.6 ms` (25 tok), `pack` `104.2 ms` (**99.5% offload**), `blast` `123.8 ms`, `diff` `95.3 ms` | `npm run test:py` |
| **5. Behavioral Sign Test** | **12/12 wins**, `0` losses, exact two-sided **`p = 0.000488`** | `node bench/grade.js bench/fixtures --reveal` |

---

## CLI Reference

```bash
shadibrain init [--profile minimal|standard|full] [--preset list] [--vault path] [--dry-run] [--yes] [--uninstall]
shadibrain doctor [--json]               # Full health, hook, cache-stability, and budget diagnostics
shadibrain budget [--json]               # Audit unconditional CLAUDE.md + rules + hook injection
shadibrain bench [--json] [--svg]        # Run 5-track benchmark suite (optionally regenerate SVGs)
shadibrain check-bash "<cmd>" [--powershell] # Test any command against the Bash/PowerShell Firewall
shadibrain boost <index|query|blast|pack|contracts|memory|loop|cache-audit|skills> [args...]
shadibrain mcp                           # Start the zero-token JSON-RPC 2.0 stdio MCP server
shadibrain route <plan|audit|build|tests|search|small-edit>
shadibrain ledger <list|set|inject>      # Manage per-project cross-session task ledger
```

---

## Deep-Dive Guides

- [Quickstart & Rollback Guide](docs/guides/QUICKSTART.md)
- [Architecture & Prompt-Cache Deep Dive](docs/guides/ARCHITECTURE.md)
- [Bash & PowerShell Firewall Specification](docs/guides/BASH_GUARD.md)
- [Zero-Token Boosters & MCP Server Reference](docs/guides/BOOSTERS.md)
- [Opt-In Presets Guide](docs/guides/PRESETS.md)
- [Benchmarks & Statistical Methodology](docs/guides/BENCHMARKS.md)
- [Community Host Adapters (Antigravity, Cursor, Codex, Generic MCP)](docs/guides/COMMUNITY_ADAPTERS.md)
- [Security Policy & Threat Model](SECURITY.md)
- [Interactive Benchmark & Architecture Monograph (GitHub Pages)](https://shadsks.github.io/shadibrain/)

---

## License

[MIT](LICENSE)
