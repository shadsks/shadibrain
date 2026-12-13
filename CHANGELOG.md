# Changelog

All notable changes to shadibrain are documented in this file.

## [1.1.0] - 2026-12-13

### Added
- **Terminal Statusline (`src/core/statusline.js`, `shadibrain statusline`)**: Renders live git branch/dirty state, context-injection budget status, optional telemetry bar, and wide/compact/JSON modes.
- **Opt-In Session Capture (`src/core/session-capture.js`, `--session-capture`)**: Redacted `SessionEnd`/`PreCompact` turn-summary recorder with rotation, daily note linking, and strict DLP scrubbing (OFF by default).
- **Contextual Next-Action Advisor & Offline Skill Miner (`src/core/suggest.js`, `shadibrain suggest`)**: Deterministic repo-state suggestion ranking (`clean`/`dirty`/`staged`/`conflicts`/`ahead`) and offline n-gram mining over `actions.jsonl`.
- **Plugin Manual-Only Frontmatter Enforcer (`src/core/pm-manual.js`, `shadibrain pm-manual`)**: Enforces `disable-model-invocation: true` on cached plugin `SKILL.md` and `commands/*.md` files with reversible `--auto`, multi-plugin support, and `shadibrain doctor` integration.
- **Zero-API Local AST Code Graph (`src/memory/graphify-local.js`, `shadibrain graph`)**: Pure Node.js JS/TS/Python AST graph builder (`build`, `update`, `query`, `path`, `explain`, `stats`) with incremental `mtimeMs`/`sha256` cache invalidation and allowlisted child env helpers.
- **Tamper-Checked Lesson Store (`src/core/refine.js`, `shadibrain refine`)**: Session-scoped evidence-backed lesson distillation (`apply`, `list`, `index`, `promote`, `rollback`, `show`) with `--dry-run`, `--dedupe`, explicit `--go` promotion gate, `sha256` + `history.jsonl` tamper detection, and symlink/hardlink defense.
- **Cross-Platform Git Pre-Commit Gate (`src/precommit/install.js`, `templates/git-hooks/pre-commit`, `shadibrain precommit`)**: Opt-in per-repo pre-commit installer with Husky/Lefthook `--chain` support, backup/unchain rollback, and global `core.hooksPath` safety refusal.
- **Standalone Bash-Guard Registrar (`src/guards/bash-guard-register.js`)**: Strict UTF-8/JSON idempotent `PreToolUse` settings registrar with atomic temp -> backup -> rename writes and symlink preservation.
- **T12 Verification Fixtures & v1.1 E2E Smoke Suite**: Added `tests/fixtures/t12-{baseline,red,green}.txt`, `tests/cli-v11-e2e.test.js`, Track 9 (`coreModules`) benchmarks, and strict `<700` token standard budget ceiling assertions (`--assert-budget`).
- **Refreshed Official Branding**: Updated `docs/assets/shadibrain-logo.jpg` and `docs/assets/favicon.png`, plus `docs/guides/CLI_WORKFLOWS.md`.

### Fixed
- **Hybrid Memory 4 KB Truncation (`boosters/sb_hybrid_memory.py`)**: Raised embedding window from `4,000` to `16,000` chars (FTS5 `32,000`), restoring `100% Recall@3` across all guides.
- **Telemetry Strip SVG Overflow (`bench/run-bench.js`, `docs/assets/telemetry-strip.svg`)**: Widened strip to `920x120` with per-column `<clipPath>` and compact captions so column metrics never overlap dividers.
- **CLI Boolean Flag Parsing (`bin/shadibrain.js`)**: Added explicit `BOOL_FLAGS` set so boolean flags never swallow trailing positional path arguments.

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
