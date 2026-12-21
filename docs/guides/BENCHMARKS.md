# Benchmarks & Methodology (9-Track Offline + Live A/B Suite)

## Reading Guide

The terms on this page mean the following:

- **Tokens:** The units that AI models charge by. One token is about 4 characters of English or code. Fewer tokens sent means a lower bill and faster replies.
- **Zero-token:** Work that runs on your own computer, so no AI model is paid to do it.
- **Prompt-cache savings:** When the start of a conversation is byte-identical from one request to the next, Claude bills it as a cache hit. On Claude Sonnet 5.5 and Opus 5.5, a cache hit costs 5% of the normal input price. shadibrain checks that its own hook output does not change between requests, so it does not break the cache.
- **p95 latency (`0.016 ms`):** 95 of 100 firewall checks finish within 0.016 milliseconds.
- **Recall@3 (`100%`):** For 5 of 5 test questions, the correct document was in the top 3 search results. The test uses a frozen copy of the guides in `bench/recall-docs/`, so later guide edits do not change this number.
- **DLP (data loss prevention):** A scan that blocks passwords, API keys, and private tokens when written through Claude Code's `Write`, `Edit`, or `MultiEdit` tools. Bash commands (such as `echo KEY > .env`) are not secret-scanned, and staged git commit scanning requires opting in with `shadibrain precommit install`.

---

Every performance, safety, and token-efficiency claim in **shadibrain** is backed by a single offline, zero-dependency command that outputs raw machine-readable JSON ([`bench/results/latest.json`](../../bench/results/latest.json)) and regenerates all 5 XML-validated SVG charts:

```bash
# Run all 9 offline tracks and print tabular summary
node bin/shadibrain.js bench

# Export raw JSON + regenerate all 5 SVG charts
node bin/shadibrain.js bench --svg --json
```

## Reference Workstation

- **Platform**: `win32` (`x64`), 16 CPUs
- **Runtimes**: Node.js `v26.13.1`, Python `3.11.15` (pure stdlib, 0 npm / 0 pip dependencies)
- **Raw data**: [`bench/results/latest.json`](../../bench/results/latest.json)

---

## Track 1: Context Injection Budget & Scaling Matrix

Measures every character unconditionally loaded at Claude Code `SessionStart` (`CLAUDE.md` + recursive `@import` chain + unconditional `rules/*.md` + `AGENTS.md` + SessionStart hooks + MCP schema overhead) inside isolated temporary directories.

This track compares two hand-written fixtures: an example `8,347`-token multi-plugin config against shadibrain's own footprint (`432` minimal, `652` standard, `877` full). Installing shadibrain does not automatically shrink your `CLAUDE.md`; `shadibrain budget` reports your always-loaded size so you can trim it yourself.

![shadibrain session and MCP token budget](../assets/chart-budget.svg)

| Configuration (Fixture Comparison) | Always-Loaded Chars | Est. Tokens (`chars / 4`) | Difference vs Example Fixture |
| :--- | :---: | :---: | :---: |
| Example Unoptimized Config Fixture | 33,386 | 8,347 | example fixture |
| **shadibrain minimal** (Firewall + DLP + Budget) | 1,727 | 432 | `7,915` fewer tok |
| **shadibrain standard** (+ Boosters + 2-Tool MCP) | 2,607 | 652 | `7,695` fewer tok |
| **shadibrain full** (+ Bounded Cross-Session Ledger) | 3,507 | 877 | `7,470` fewer tok |

---

## Track 2: Prompt-Cache Prefix Stability & 100-Turn Economics

`boosters/sb_cache_guard.py` runs `SessionStart` hooks twice back-to-back and checks `stdout_1 === stdout_2` so `shadibrain doctor` detects volatile hook output that would bust prompt caching. Using the same `claude-sonnet-5-5` list prices as `bench/cost-estimate.js` (`$2.50/MTok` 5-minute cache write vs `$0.10/MTok` cache hit, retrieved 2026-12-16) over a modeled 100-turn coding session with a 25,000-token prefix:

![shadibrain 100-turn session and cache economics](../assets/chart-economics.svg)

| Metric | Volatile / Unoptimized Model | `shadibrain` Byte-Stable | Delta |
| :--- | :---: | :---: | :---: |
| SessionStart byte determinism (measured) | fails (cache bust/turn) | **PASS (`100%` identical)** | detected by `doctor` |
| 100-turn prefix cache cost (modeled: 25k prefix, Sonnet 5.5 rates) | `$6.25` | **`$0.31`** | **-95.0%** |
| 100-turn total session input tokens (**modeled from constants**, not measured) | `2,216,108` tok | **`78,196` tok** | **-96.5% (modeled)** |

---

## Track 3: 104-Vector Adversarial Bash & PowerShell Firewall

Evaluates **104 real command vectors** across 7 threat & false-positive categories plus a 50-pass (**5,200-command**) sustained throughput benchmark:

![shadibrain 104-vector adversarial firewall matrix](../assets/chart-security.svg)

| Threat / Test Category | Exact Match | Verdict Class |
| :--- | :---: | :--- |
| Root & Drive Recursive Delete (`rm -rf /`, `C:\`, `/mnt/c`, `rd /s/q`) | **16 / 16 (100%)** | Hard `deny` |
| Home, Parent & Wildcard Delete (`~`, `$HOME/`, `../*`, `*`) | **14 / 14 (100%)** | Hard `deny` |
| Wrapper & Subshell Evasions (`sudo`, `env -iS`, `xargs`, `docker exec`, `kubectl exec`, `sh -c`) | **16 / 16 (100%)** | Hard `deny` |
| Encoding, Backslash, Redirect & PowerShell Obfuscation (`$'\x2f'`, `r\m`, `/>/dev/null`, `pwsh -c`) | **12 / 12 (100%)** | Hard `deny` |
| Force Push & History Rewrite (`-f`, `--force`, `-fu`, `+main`, `--mirror`, `--no-pager`) | **12 / 12 (100%)** | Hard `deny` |
| 26 Destructive Ask Families (`git reset --hard`, `docker prune`, `kubectl delete`, `terraform destroy`, SQL `DROP`/`DELETE`) | **18 / 18 (100%)** | Interactive `ask` |
| Benign False-Positive Traps (`--force-with-lease`, commit messages, heredocs, `--dry-run`, `WHERE`) | **16 / 16 (100%)** | Clean `allow` (`0` FP) |

- **Overall accuracy**: **104 / 104 (100.0%)** | Precision `100.0%` | Recall `100.0%` | F1 `100.0%`
- **Latency**: `p50 = 0.006 ms` | **`p95 = 0.016 ms`** | `p99 = 0.023 ms` | `max = 0.025 ms`
- **Sustained throughput**: **412,905 commands / sec**

---

## Track 4: DLP Secret Scanner & 1 MB Linear-Time Throughput

- **Credential catch rate**: **13 / 13 families (100.0%)** (RSA Private Key, JWT, GitHub PAT, `sk-`, Stripe, AWS AKIA, Slack, Google API/OAuth, npm token, Bearer token, URL credentials, generic secret assignment).
- **Benign engineering traps**: **0 / 10 false positives** (including `process.env`, `os.environ`, `[REDACTED]`, `Bearer [REDACTED]`, shell vars).
- **1 MB synthetic source scan**: **`7.28 ms`** (**`137.4 MB/s`**), `0` false positives, linear-time scan on 1 MB test input.
- **Scope**: PreToolUse write guard covers `Write`, `Edit`, and `MultiEdit` tools only (Bash commands are not secret-scanned). Staged git commit scanning is opt-in via `shadibrain precommit install`.

---

## Track 5: 25 Zero-Token Boosters (In-Process Core + 1,000-Symbol Scale + Recall@3)

Measures BOTH pure in-process algorithm latency across all 25 engines (what persistent MCP/library callers pay) and cold-start CLI subprocess wall time (including Python interpreter boot on Windows):

![shadibrain core engine latency](../assets/chart-latency.svg)

| Zero-Token Engine | In-Process Core Latency | Cold CLI Subprocess | Scale / Quality Result | Cloud Tokens |
| :--- | :---: | :---: | :--- | :---: |
| `inklingTriage` (`P0`-`P3` Classifier) | **`0.022 ms`** | - | Deterministic priority & route classification (`P0` security) | **0** |
| `skillMatch` (Dynamic Router) | **`0.034 ms`** | - | Subagent capability narrowing | **0** |
| `sandboxSlop` (Anti-Slop Diff Scan) | **`0.035 ms`** | - | Clean verdict on staged diff (`pass`/`fail`) | **0** |
| `contractDiff` (AST + Schema) | **`0.081 ms`** | `158 ms` | Caught injected required param & return type break | **0** |
| `universalDispatch` (Cross-Host Hooks) | **`0.126 ms`** | - | Generic `pre-tool` event normalized to a bridge stage and rendered back | **0** |
| `evictorPrune` (LRU + Relevance) | **`0.129 ms`** | - | 42 entries to a 400-token cap, **-91.4%** packet, pinned anchors kept | **0** |
| `autofixDetect` (5-Language Detect) | **`0.151 ms`** | - | Auto-detects `ruff`, `eslint`, `biome`, `gofmt`, `rustfmt` | **0** |
| `hookBridgeDlp` (Pre-Bash Guard) | **`0.235 ms`** | - | Denied a fake AWS key; the stage runs under its timeout guard | **0** |
| `autoRefine` (Workflow N-Gram Miner) | **`0.245 ms`** | - | Mined 4 repeated cross-session workflows | **0** |
| `banditPick` (UCB1 / Thompson) | **`0.371 ms`** | - | Prior-seeded model-route selection with state persistence | **0** |
| `hybridMemory` (BM25 + 128d RRF) | **`0.59 ms` avg** | - | **100% Recall@3** (5 of 5 probes) across a frozen copy of the 10 `docs/guides/` files in `bench/recall-docs/` | **0** |
| `symbolQuery` (SQLite FTS5) | **`0.645 ms`** | `81.5 ms` | **1,000 symbols** across 100 files indexed in `382.71 ms` | **0** |
| `graphDaemon` (Incremental Watcher) | **`1.553 ms` query** | - | Incremental SQLite FTS5 index (`5.361 ms`) + symbol query | **0** |
| `loopBreaker` (Circuit Breaker) | **`3.366 ms`** | `82.5 ms` | Warned @ 3x, blocked @ 4x identical failures | **0** |
| `telemetry` (PII-Safe JSONL Store) | **`4.281 ms`** | - | Record + PII strip + percentile aggregate | **0** |
| `codemodRename` (AST Symbol Rename) | **`5.615 ms`** | - | Token-safe Python/JS rename + syntax check + atomic rollback | **0** |
| `inklingJobs` (SQLite Priority Queue) | **`11.853 ms`** | - | Enqueue + RAM-guarded priority drain | **0** |
| `replayBench` (Trace Replay) | **`16.446 ms`** | - | Deterministic `93.8%` router char savings | **0** |
| `nervousTick` (Drift & Health Tick) | **`18.873 ms`** | - | Repo dirtiness, budget, symbol graph & backoff alerts | **0** |
| `contextPack` (`<=1,200` cap) | **`32.32 ms`** | `109.6 ms` | **99.9% token offload** (`159,477` -> `313` est. tok) | **0** |
| `precommitScan` (DLP + Slop + Taint) | **`101.426 ms`** | - | Hunk-scoped staged diff + SQLite contract check | **0** |
| `briefCompile` (`<worker-ir>` `<8k`) | **`189.217 ms`** | - | Validated `<worker-ir>` brief with symbol map & blast radius | **0** |
| `blastRadius` (AST + Git Co-Change) | **`195.14 ms`** | `237.6 ms` | 1-hop + 2-hop callers + minimal test slicer | **0** |

---

## Track 6: Live MCP JSON-RPC 2.0 Protocol & Schema Footprint

Spawns `boosters/sb_mcp_server.py` over real stdio pipes and executes `initialize` -> `tools/list` -> `tools/call`:

- **Tools exposed**: `2` (`shadibrain_list`, `shadibrain_run`) covering all 25 zero-token boosters.
- **Measured schema overhead**: `980` chars (**`+245` est. tokens per request**, strictly under the `350`-token ceiling). Installing shadibrain adds these 245 tokens to your prompt prefix; it does not remove your other MCP servers.
- **3-call live stdio round-trip**: **`144.1 ms`** (`callOk: true`).

---

## Track 7: Rule-Checker Fixture Self-Test

`bench/grade.js` blind-labels two hand-written fixture folders (`fx-good` vs `fx-bad` in `bench/fixtures/`) as `X`/`Y` via seeded `mulberry32` PRNG (`seed=20261210`) across 12 scenarios to verify that the local rule-checker scores the known-good fixtures above the known-bad ones.

- **Result**: **`12 / 12` pairs matched**, `0` mismatches, `0` ties.
- **Scope**: This is a self-test of the rule-checker against hand-written text files. It does not measure live model behavior.

---

## Track 8: Cross-Session Atomic Ledger & Lockfile Concurrency Stress

Executes **50 locked atomic `upsertEntry()` writes** with injected synthetic credentials:

- **Throughput**: `50` locked writes in **`57.8 ms`** (**`865 ops/sec`**).
- **Data & DLP Integrity**: **`0` corrupted files**, **`0` leaked credentials** (all redacted to `[REDACTED]`), SessionStart inject strictly bounded (`1,497 <= 1,500` chars).

---

## Track 9: Core Harness Modules & Local AST Code Graph

Measures the pure Node.js zero-dependency engines on the live `shadibrain` repository:

| Module | Operation Measured | Live Result | Integrity Check |
| :--- | :--- | :---: | :--- |
| `graphify-local` | Full JS/TS/Python AST code-graph build | **`72.99 ms`** | `1,249` nodes, `6,357` edges |
| `graphify-local` | Warm incremental update (`mtimeMs` + `sha256` cache) | **`29.17 ms`** | Full cache reuse verified |
| `graphify-local` | Multi-hop directed BFS `shortestPath` | **`8.483 ms`** | Exact 2-hop path verified |
| `refine` | Full `apply` -> `promote` -> `show` -> `rollback` cycle | **`21.36 ms`** | `sha256` + `history.jsonl` tamper verified |
| `pm-manual` | `100x` `withFlag` + `withoutFlag` frontmatter round-trips | **`0.0051 ms/op`** | `0.51 ms` total, byte-preserving |
| `suggest` | `parsePorcelain` + deterministic `rankSuggestions` | **`0.198 ms`** | `5` deterministically ranked actions |
| `statusline` | Wide terminal statusline render | **`0.459 ms`** | Zero external spawns in pure format path |
| `precommit` | Husky hook `injectChain` + `stripChain` round-trip | **`0.144 ms`** | Byte-identical original hook restoration |

---

## Dollar estimate per session

### Measured live A/B cost first (Track 10)

In the live 10-task A/B run ([`docs/guides/LIVE_TRACES.md`](LIVE_TRACES.md), `claude-sonnet-5-5`, ~5 turns per synthetic task), total measured API cost moved from **`$0.6314` to `$0.5039` (-20.2%, about `$0.013` per task)**.

**Important confound:** In `bench/run-e2e-traces.js:53-72`, the control arm received a 4-line block repeated 28 times (~8,000 chars, including "Before refactoring, carefully inspect every file in the repository to avoid missing callers"), while the shadibrain arm received a 2-line `CLAUDE.md`. Because the two arms did not share the same `CLAUDE.md`, the `-20.2%` drop mostly measures `CLAUDE.md` size and prompt differences, not hooks or MCP alone.

### Heavy-session cost estimate (`bench/cost-estimate.js`)

[`bench/cost-estimate.js`](../../bench/cost-estimate.js) converts the token counts in `bench/results/latest.json` into an estimated dollar saving for a **heavy-session example** (100 model requests). Every dollar figure below is an estimate, not a measured bill.

```bash
node bench/cost-estimate.js                         # claude-sonnet-5-5, 100 requests
node bench/cost-estimate.js --model claude-opus-5-5 --turns 40 --json
```

**Prices.** Claude list prices from <https://platform.claude.com/docs/en/about-claude/pricing>, retrieved 2026-12-16, in USD per million tokens:

| Model | Input | 5-minute cache write | Cache hit | Output |
| :--- | ---: | ---: | ---: | ---: |
| `claude-sonnet-5-5` | $2.00 | $2.50 | $0.10 | $10.00 |
| `claude-opus-5-5` | $4.00 | $5.00 | $0.20 | $20.00 |

**Measured inputs** (from `latest.json`):

- MCP tool schema overhead added by shadibrain: **`+245` tokens per request** (2 tools, Track 6). Counted as a cost, once; there is no assumed 48-tool baseline.
- One full-repo discovery pass: `159,477` -> `313` tokens (Track 5, naive read compared with `pack` + `query`, saving `159,164` tokens).
- Context evictor packet: `91.4%` smaller (Track 5, saving `18,280` tokens on 20,000 history tokens).
- Example `CLAUDE.md` fixture (conditional, user action only): `8,347` -> `652` tokens per request (Track 1; `652` already includes shadibrain's MCP schema once, so `245` is not subtracted a second time).

**Heavy-session assumptions** (change each one with a flag):

- `--turns 100`: model requests in a heavy session.
- `--discoveries 1`: full-repo discovery passes per session.
- `--history-tokens 20000`: history tokens compacted once per session by the context evictor.
- Output tokens do not change, so the estimate does not count them.
- With prompt caching, per-request prefix deltas are billed once at the cache-write price and then at the cache-hit price. Discovery and evictor savings are billed once at the input price.

**Result** with the defaults (heavy-session 100-request example; every figure is an estimate):

| Model & Scenario | Estimated saving (with prompt caching) | Estimated saving (without prompt caching) |
| :--- | ---: | ---: |
| `claude-sonnet-5-5` **standalone** (shadibrain only, `CLAUDE.md` unchanged) | **$0.35** (`$0.35` once - `$0.003` MCP schema) | **$0.31** (`$0.35` once - `$0.05` MCP schema) |
| `claude-sonnet-5-5` **conditional** (if you also trim `CLAUDE.md`, example `8,347` -> `652` tok) | **$0.45** (`$0.10` prefix + `$0.35` once) | **$1.89** (`$1.54` prefix + `$0.35` once) |
| `claude-opus-5-5` **standalone** (shadibrain only, `CLAUDE.md` unchanged) | **$0.70** (`$0.71` once - `$0.006` MCP schema) | **$0.61** (`$0.71` once - `$0.10` MCP schema) |
| `claude-opus-5-5` **conditional** (if you also trim `CLAUDE.md`, example `8,347` -> `652` tok) | **$0.90** (`$0.19` prefix + `$0.71` once) | **$3.79** (`$3.08` prefix + `$0.71` once) |

Claude Code uses prompt caching by default, so the first column is the realistic case. Track 2 uses the same Claude Sonnet 5.5 prices (`$2.50` cache write, `$0.10` cache hit) imported directly from `bench/cost-estimate.js`. `tests/cost-estimate.test.js` checks the arithmetic.
