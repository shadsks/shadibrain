# Changelog

All notable changes to shadibrain are documented in this file.

## [2.0.0] - 2026-12-29

### Added
- **Rust + Blood Native Fused Engine (`engine/`, `shadibrain-engine`)**: Added the complete Rust 2021 native engine (19 modules including fused `aep.rs`, `bash_firewall.rs`, `sarif_scan.rs`, `v11_hotpath.rs`, `catalog.rs`, `mcp_proxy.rs`) paired with 11 Blood policy modules (`engine/policies/*.bl`), bundled SQLite WAL, portable `SHADIBRAIN_HOME` resolution, 26 passing `cargo test` unit tests (`0.04s`), and 3-OS Rust CI verification.
- **Companion CLI Bootstrap Installer (`shadibrain doctor --install`)**: Auto-detects and provisions optional companion CLIs (`rtk`, `ast-grep`, `semgrep`, `blood-browser`) via host package managers (`npm`, `cargo`, `pipx`, `pip`, `brew`) with `--dry-run`, `--only`, and `--json`.
- **v2.0.0 GA Complete Superbrain v3.5 Parity (`tests/v2-release-gate.test.js`)**:
  - Unifies all 8 open-source layers with zero runtime dependencies: Core CLI & Budget Auditor (`v1.1`), 25 Zero-Token Python Boosters & 245-tok 2-tool MCP Server (`v1.2`), AEP Capability Lattice + ast-grep/Semgrep/SARIF `shadibrain scan` (`v1.3`), 7-Host Native Adapters & Coordinator Runtime (`v1.4`), Token-Saver CLI Compression Engine & MCP One-Owner Router (`v1.5`), 10 Modular Skill Packs including Blood Browser & BloodBag (`v1.6`), and Secret-Free Provider Health Failover + Team Config Bundles + Cross-OS Hardening (`v1.7`).
  - Verified release gate checking all 8 layers, zero broken internal documentation links, fresh benchmark snapshot + SVGs, and 3-OS CI (`ubuntu-latest`, `macos-15-intel`, `windows-latest`).

## [1.7.0] - 2026-12-29

### Added
- **Secret-Free Provider Health & Failover (`src/router/provider-health.js`)**: Jittered exponential backoff and cooldown tracking for 429/5xx failover without credentials on disk.
- **Portable Team Config Bundles (`src/core/bundle-io.js`)**: DLP-redacted team config export/import.
- **Cross-OS Python 3.11+ Discovery (`src/core/python-bin.js`)**: Automatic `python3`/`python`/`py -3` fallback across Windows, macOS, and Linux.

## [1.6.0] - 2026-12-29

### Added
- **Curated Modular Skill Packs (`skills/registry.json`, `src/skills/pack-loader.js`)**: 10 progressive-disclosure skill packs aligned to Superbrain v3.5 (`engineering`, `security`, `planning`, `execution`, `context`, `blood-browser`, `bloodbag`, `ai-gemini`, `ai-adk`, `orchestration`) with hard `9,500`-char router cap enforcement.
- **Obsidian Vault Scaffold (`presets/obsidian-vault/scaffold.js`)**: Zero-hardcoded-path vault folder scaffolder with `--dry-run` support.

## [1.5.0] - 2026-12-29

### Added
- **Token-Saver Compression Engine (`compress/core.py`, `tests/test_compress_core.py`)**: Zero-dep CLI output compressor preserving 100% of test failure lines and stack traces, scrubbing secrets before output, and passing binary streams through safely.
- **MCP One-Owner Router (`src/mcp/mcp-routing.json`, `src/mcp/mcp-router.js`, `tests/mcp-router.test.js`)**: Superbrain v3.5 one-owner capability manifest (`blood-browser`, `context-mode`, `lean-ctx`, `ast-grep`, `serena`, `jcodemunch`, `headroom`, `context7`, `shadibrain-boosters`), preset bundles, and duplicate-server bloat auditor.

## [1.4.0] - 2026-12-29

### Added
- **7-Host Native Adapters (`adapters/`)**: Shared ESM hook runtime (`adapters/shared/common.mjs`, `ts_exec.py`, `normalize-event.js`), full Antigravity plugin & 5 lifecycle hooks (`adapters/antigravity/`), Cursor (`.cursor/rules` + MCP), OpenCode, Hermes, Qoder, and generic `AGENTS.md` adapters, plus `shadibrain hosts` auto-detection.
- **Coordinator Mode Runtime (`src/coordinator/`)**: State machine (`coord-state.js`), direct-edit guard (`coordinator-guard.js`), deterministic `<8k`-char handoff validator (`handoff-validator.js`), DLP-redacted relay journal (`relay.js`), `shadibrain coordinator status|reset|handoff-check`, and `docs/guides/COORDINATOR_MODE.md`.

## [1.3.0] - 2026-12-29

### Added
- **Agent Execution Policy (AEP) Capability Lattice (`src/aep/`)**:
  - Base capability lattice (`src/aep/lattice.base.yaml`) and default tool allowlist (`src/aep/tools.txt`).
  - Zero-dep lattice compiler (`src/aep/aep-build-policy.js`) with schema validation, 3-color DFS cycle detection, and fast runtime `policy.json` + `lattice.yaml` + `caw-claude-code.gap` emission.
  - Fail-closed `PreToolUse` admission controller (`src/aep/aep-admit.js`) supporting `enforce`, `audit`, and `off` modes, finite-TTL grants (`grants.json`), `100 KB` verbatim byte cap, Bash/PowerShell + 15-pattern DLP walls, and secret-redacted `aep-journal.jsonl` logging.
  - Operator CLI toolkit (`aep-allow.js`, `aep-switch.js`, `aep-probe.js`, `aep-journal-tail.js`, `aep-apply-policy.sh`, `aep-apply-policy.ps1`, `aep.env.example`) exposed via `shadibrain aep <build|admit|allow|switch|probe|tail>`.
  - Optional AEP lattice wiring in `shadibrain init --profile full` (`guards.aepLattice: true`) and `shadibrain.schema.json`, plus Track 10 AEP admission latency benchmarking (`0.058 ms` p95).
- **Static Security Rule Packs, SARIF 2.1.0 Reporter & `shadibrain scan` (`rules/`, `src/guards/scan.js`, `src/guards/sarif-reporter.js`)**:
  - Portable `ast-grep` structural smell packs (`rules/astgrep/{sgconfig,javascript-smells,typescript-smells,tsx-smells,python-smells}.yml`) and CWE-mapped Semgrep security ruleset (`rules/semgrep/shadibrain-security.yml`).
  - Optional `ast-grep` and `semgrep` scan stage in `src/guards/lint-gate.js` with version-banner verification (preventing Linux `/usr/bin/sg` misidentification).
  - `shadibrain scan` CLI combining line-by-line DLP secret scanning, source-to-sink taint heuristics, optional `ast-grep`/`semgrep`, and SARIF 2.1.0 export for GitHub Code Scanning, wired into CI self-checks.
- **Unified Gate Schema & Cross-Gate Precedence**: Shared `formatHookDecision()` and `resolveGatePrecedence()` enforcing `hard-deny > AEP deny > ask > allow` across `bash-guard.js` and `aep-admit.js`.
- **Guides**: Added `docs/guides/AEP_POLICY.md` and `docs/guides/STATIC_SECURITY.md`, and updated `SECURITY.md`.

### Fixed
- **Windows Path & Symlink Hardening (`src/aep/aep-admit.js`)**: Added `normalizeAndResolvePath()` blocking NUL bytes, Windows device prefixes (`\\?\`, `\\.\`), and workspace-root traversal/symlink escapes.
- **PowerShell Encoded-Command & Subexpression Evasion (`src/guards/bash-guard.js`)**: Decodes `-EncodedCommand`/`-ec`/`-enc`/`-e` base64 UTF-16LE payloads, inspects `iex`/`Invoke-Expression`, and recursively scans PowerShell `$(...)` subexpressions, verified by 20 new adversarial test vectors.
- **Cross-OS CI Matrix (`.github/workflows/ci.yml`)**: Switched macOS runner to `macos-15-intel` with `concurrency` and `timeout-minutes: 20` to eliminate `macOS arm64` runner-pool exhaustion cancellations.

## [1.2.0] - 2026-12-21

### Added
- **Full 25-Booster CLI & Compact MCP Parity (`boosters/sb_boost.py`, `boosters/sb_mcp_server.py`)**: Exposed all 25 zero-token Python 3.11+ stdlib boosters via `sb_boost.py` and the 2-tool stdio MCP server (`shadibrain_list`, `shadibrain_run`) at `245` tokens total schema overhead (strictly under the `350`-token ceiling).
- **Empirical Bandit Model-Route Optimizer (`boosters/sb_bandit_router.py`, `shadibrain boost bandit`)**: UCB1 and Beta-Bernoulli Thompson Sampling route optimizer seeded from `src/router/route-matrix.json` priors, with exponential decay, portable user runtime state persistence, and corrupt-state reset with stderr warning.
- **Compact Worker-Brief Compiler (`boosters/sb_brief_compiler.py`, `shadibrain boost brief`)**: Generates `<worker-ir>` briefs strictly under the 8k char cap with AST symbol maps, blast radius, secret masking, canonical section ordering, and `Done when`/`Never touch`/`Stop if` schema validation.
- **Incremental AST Graph Daemon (`boosters/sb_graph_daemon.py`, `shadibrain boost graph-daemon`)**: Zero-dep SQLite FTS5 symbol and import-edge watcher with atomic `O_CREAT|O_EXCL` pidfile lock, stale-PID recovery, graceful shutdown, and `127.0.0.1` JSON health/control socket.
- **Periodic Nervous System Tick Engine (`boosters/sb_nervous_system.py`, `shadibrain boost nervous`)**: Tracks repo dirtiness, context budget, hybrid memory staleness, symbol graph counts, and bandit routes with configurable alert thresholds and quiet-mode exponential backoff.
- **Privacy-First Local Telemetry Store (`boosters/sb_telemetry.py`, `shadibrain boost telemetry`)**: Append-only local JSONL token and latency metrics store with PII/secret stripping, compaction rollups, percentile aggregation, and CSV/JSON export.
- **Deterministic Session-Trace Replay Bench (`boosters/sb_replay_bench.py`, `shadibrain boost replay`)**: Replays historical prompts through dynamic skill matching with SHA-256 `inputDigest` repeatability, skill-listing frontmatter auditing, and baseline regression comparison.
- **Automated Post-Run Auto-Refine Extractor (`boosters/sb_auto_refine.py`, `shadibrain boost auto-refine`)**: Mines repeated cross-session workflow n-grams and loop-breaker failure clusters into schema-valid `shadibrain refine` proposals and Python macro drafts.
- **Optional Inkling Local Job Queue, Triage & Loopback Server (`boosters/sb_inkling_jobs.py`, `boosters/sb_inkling_triage.py`, `src/server/inkling-server.js`, `docs/guides/INKLING.md`)**: Priority-ordered SQLite async job queue with RAM-load guard (`<75%`), deterministic `P0`-`P3` issue/task classifier, boundary fuzz matrix generator, git-tree Q&A cache, and strict `127.0.0.1` zero-dep HTTP API with timing-safe Bearer token guard.
- **v7/v8/v9 Integration Regression Suites & 25-Booster Benchmark Track (`tests/test_boosters_v7.py`, `tests/test_boosters_v8.py`, `tests/test_boosters_v9.py`, `bench/run-bench.js`)**: End-to-end cross-booster integration coverage, `<350`-token MCP schema assertion, and live latency benchmarking across all 25 engines.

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
