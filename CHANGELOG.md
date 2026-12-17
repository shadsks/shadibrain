# Changelog

All notable changes to shadibrain are documented in this file.

## [Unreleased]

### Added
- **Empirical Bandit Model-Route Optimizer (`boosters/sb_bandit_router.py`, `shadibrain boost bandit`)**: UCB1 and Beta-Bernoulli Thompson Sampling route optimizer seeded from `src/router/route-matrix.json` priors, with exponential decay, portable user runtime state persistence, and corrupt-state reset with stderr warning.
- **Compact Worker-Brief Compiler (`boosters/sb_brief_compiler.py`, `shadibrain boost brief`)**: Generates `<worker-ir>` briefs strictly under the 8k char cap with AST symbol maps, blast radius, secret masking, canonical section ordering, and `Done when`/`Never touch`/`Stop if` schema validation.

### Removed
- **`design-unslop` preset**: Removed from shadibrain and moved to a separate project. The `presets.designUnslop` config key is ignored when loading existing configs, and `--preset design-unslop` prints a warning and is ignored.

## [1.1.0] - 2026-12-16

### Added
- **Autofix Engine (`boosters/sb_autofix.py`, `shadibrain boost autofix`)**: Detects project linters/formatters (`ruff`, `eslint`, `biome`, `gofmt`, `rustfmt`), runs fixes under a timeout, and squeezes verbose lint logs down to actionable error lines.
- **AST Codemod Engine (`boosters/sb_ast_codemod.py`, `shadibrain boost codemod`)**: Token-safe Python and JS/TS refactors (`rename-symbol`, `add-import`, `guard-clause`, `replace-import`, `rename-kwarg`) with dry-run diffs, syntax validation, and atomic rollback on failure.
- **Staged Git Pre-Commit Scanner (`boosters/sb_git_precommit.py`, `shadibrain boost precommit`)**: Hunk-scoped staged-diff scanner for leaked secrets, swallowed errors, weakened tests, and source-to-sink taint flows with `# shadibrain-allow:` directives.
- **Shadow Sandbox (`boosters/sb_shadow_sandbox.py`, `shadibrain boost sandbox`)**: Runs diff anti-slop checks (`slop`), isolated temporary git-worktree test preflight (`preflight --isolated`), and `O(log H)` automated hunk bisect (`bisect`) with automatic `finally`-block cleanup on failure.
- **Hook Bridge (`boosters/sb_hook_bridge.py`, `shadibrain boost hook-bridge`)**: Stdin/stdout JSON protocol adapter for `pre-edit`, `pre-bash`, `post-edit`, `post-bash`, and `stop` stages with per-stage timeout guards, child process-tree termination, and configurable fail-closed/fail-open policies.
- **Universal Hooks Dispatcher (`boosters/sb_universal_hooks.py`, `shadibrain boost hooks`)**: Cross-host lifecycle hook normalizer for `claude`, `antigravity` (`agy`), `cursor`, and `generic` hosts.
- **Context Evictor (`boosters/sb_context_evictor.py`, `shadibrain boost evict`)**: Builds token-capped `<continuation-packet>` summaries from session transcripts using pinned anchors, LRU recency, kind weights, and query relevance.
- **Session Cost Estimator (`bench/cost-estimate.js`, `tests/cost-estimate.test.js`)**: Converts measured token counts in `bench/results/latest.json` into heavy-session (100-request) USD estimates using Claude list prices (checked 2026-12-16), separating standalone savings (`$0.24` Sonnet / `$0.48` Opus cached, counting `+230` MCP schema tokens/request as a cost) from conditional savings if the user trims `CLAUDE.md` (`$0.34` Sonnet / `$0.68` Opus cached).
- **Claude Code Plugin Manifest (`.claude-plugin/plugin.json`)**: Validated plugin manifest exposing standard hooks and the 230-token `shadibrain-boosters` MCP server (`claude plugin validate --strict .`).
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
- **Hook-Bridge Full-Payload DLP Scan & Stdin Cap (`boosters/sb_hook_bridge.py`)**: Scans the full serialized tool-input payload for hardcoded secrets (not only top-level string fields) and caps stdin payload reads to prevent memory abuse.
- **Hook-Bridge Fail-Closed Stop-Hook Loop (`boosters/sb_hook_bridge.py`)**: Prevents an infinite stop-hook retry loop when the `stop` stage times out or fails under a fail-closed policy.
- **Context Evictor Secret Masking & Error Resolution (`boosters/sb_context_evictor.py`)**: Redacts credentials before writing continuation packets and tightens error-resolution matching so unresolved errors are retained accurately.
- **Hybrid Memory Recall Window, Cutoff & Frozen Fixture (`boosters/sb_hybrid_memory.py`, `bench/recall-docs/`)**: Raised the embedding window from `4,000` to `16,000` chars (FTS5 `32,000`), retained low-cosine BM25 hits in hybrid RRF ranking, and froze the 10-guide recall benchmark fixture so guide edits do not drift Recall@3 (`100%`, 5/5 probes).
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
