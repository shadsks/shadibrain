# Changelog

All notable changes to shadibrain are documented in this file.

## [1.0.0] - 2026-12-10

### Added
- **Unified CLI (`shadibrain`)**: `init` (interactive wizard + non-interactive flags + `--dry-run` + `--uninstall` with automatic backup), `doctor`, `budget`, `bench`, `boost`, `mcp`, `route`, `check-bash`, `ledger`.
- **Modular Deployment Profiles**: `minimal`, `standard`, and `full` via `shadibrain.config.json` with published JSON Schema (`shadibrain.schema.json`).
- **Bash/PowerShell Firewall (`src/guards/bash-guard.js`)**: Zero-dependency shell lexer handling quotes, ANSI-C `$'...'`, `$()`, backticks, heredocs, wrappers (`sudo`, `env -S`, `npx`, `xargs`, `docker exec`, `kubectl exec`), nested `sh -c`/`pwsh -Command`/`cmd /c`/`eval`, hard deny rules, and 26 interactive ask families.
- **Deterministic Lifecycle Guards**: PreToolUse 15-pattern DLP secret blocker, optional Go-Gate, PostToolUse bounded lint/secret dispatcher, runaway loop circuit breaker hook, and SubagentStop verification gate.
- **8 Zero-Token Python 3.11+ Stdlib Boosters + Stdio MCP Server**: `symbol-index`, `blast-radius`, `context-pack`, `contract-oracle`, `hybrid-memory` (FTS5 BM25 + 128-dim vector RRF), `loop-breaker`, `cache-guard`, `skill-match`, exposed over JSON-RPC 2.0 MCP (~220-token schema).
- **Opt-In Presets**: `design-unslop`, `concise-ste` (with optional `noEmDash`), and `obsidian-vault` (zero hardcoded paths).
- **Reproducible 5-Track Benchmark Suite (`shadibrain bench --svg`)**: Real measured JSON results, blind statistical sign-test grader, and auto-generated SVG charts.
- **Documentation & GitHub Pages Site**: Deep engineering guides and an interactive static monograph in `docs/index.html`.
