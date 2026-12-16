# Benchmarks & Methodology (9-Track Offline + Live A/B Suite)

## Plain-English Reading Guide

The terms on this page mean the following:

- **Tokens:** The units that AI models charge by. One token is about 4 characters of English or code. Fewer tokens sent means a lower bill and faster replies.
- **Zero-token:** Work that runs on your own computer, so no AI model is paid to do it.
- **Prompt-cache savings:** When the start of a conversation is byte-identical from one request to the next, Claude bills it as a cache hit. On Claude Sonnet 5.5 and Opus 5.5, a cache hit costs 5% of the normal input price. shadibrain checks that its own hook output does not change between requests, so it does not break the cache.
- **p95 latency (`0.015 ms`):** 95 of 100 firewall checks finish within 0.015 milliseconds.
- **Recall@3 (`100%`):** For 5 of 5 test questions, the correct document was in the top 3 search results. The test uses a frozen copy of the guides in `bench/recall-docs/`, so later guide edits do not change this number.
- **DLP (data loss prevention):** A scan that blocks passwords, API keys, and private tokens before they are written into files.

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

![shadibrain session and MCP token budget](../assets/chart-budget.svg)

| Configuration | Always-Loaded Chars | Est. Tokens (`chars / 4`) | Delta vs Baseline | Saved / 100 Turns |
| :--- | :---: | :---: | :---: | :---: |
| Unoptimized Multi-Plugin Baseline | 33,386 | 8,347 | baseline | 0 |
| **shadibrain minimal** (Firewall + DLP + Budget) | 1,727 | 432 | **-94.8%** | 791,500 tok |
| **shadibrain standard** (+ Boosters + 2-Tool MCP) | 2,607 | 652 | **-92.2%** | 769,500 tok |
| **shadibrain full** (+ Bounded Cross-Session Ledger) | 3,507 | 877 | **-89.5%** | 747,000 tok |

---

## Track 2: Prompt-Cache Prefix Stability & 100-Turn Economics

`boosters/sb_cache_guard.py` runs `SessionStart` hooks twice back-to-back and asserts `stdout_1 === stdout_2`. Using standard Sonnet-class API pricing (`$3.75/MTok` cache-write vs `$0.30/MTok` cache-read) over a 100-turn coding session with a 25,000-token prefix:

![shadibrain 100-turn session and cache economics](../assets/chart-economics.svg)

| Metric | Unoptimized / Volatile Hook | `shadibrain` Byte-Stable | Delta |
| :--- | :---: | :---: | :---: |
| SessionStart byte determinism | fails (cache bust/turn) | **PASS (`100%` identical)** | verified |
| 100-turn prefix cache cost (25k prefix) | `$9.38` | **`$0.84`** | **-91.0%** |
| 100-turn total session input tokens (context + MCP + discovery + loops) | `2,216,108` tok | **`78,196` tok** | **-96.5%** |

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
- **Latency**: `p50 = 0.006 ms` | **`p95 = 0.015 ms`** | `p99 = 0.025 ms` | `max = 0.040 ms`
- **Sustained throughput**: **416,216 commands / sec**

---

## Track 4: DLP Secret Scanner & 1 MB ReDoS-Free Throughput

- **Credential catch rate**: **13 / 13 families (100.0%)** (RSA Private Key, JWT, GitHub PAT, `sk-`, Stripe, AWS AKIA, Slack, Google API/OAuth, npm token, Bearer token, URL credentials, generic secret assignment).
- **Benign engineering traps**: **0 / 10 false positives** (including `process.env`, `os.environ`, `[REDACTED]`, `Bearer [REDACTED]`, shell vars).
- **1 MB synthetic source scan**: **`7.07 ms`** (**`141.5 MB/s`**), `0` false positives, linear regex runtime (zero ReDoS).

---

## Track 5: 15 Zero-Token Boosters (In-Process Core + 1,000-Symbol Scale + Recall@3)

Measures BOTH pure in-process algorithm latency (what persistent MCP/library callers pay) and cold-start CLI subprocess wall time (including Python interpreter boot on Windows):

![shadibrain core engine latency](../assets/chart-latency.svg)

| Zero-Token Engine | In-Process Core Latency | Cold CLI Subprocess | Scale / Quality Proof | Cloud Tokens |
| :--- | :---: | :---: | :--- | :---: |
| `sandboxSlop` (Anti-Slop Diff Scan) | **`0.033 ms`** | - | Clean verdict on staged diff (`pass`/`fail`) | **0** |
| `skillMatch` (Dynamic Router) | **`0.041 ms`** | - | Subagent capability narrowing | **0** |
| `contractDiff` (AST + Schema) | **`0.093 ms`** | `130.5 ms` | Caught injected required param & return type break | **0** |
| `universalDispatch` (Cross-Host Hooks) | **`0.136 ms`** | - | Generic `pre-tool` event normalized to a bridge stage and rendered back | **0** |
| `evictorPrune` (LRU + Relevance) | **`0.156 ms`** | - | 42 entries to a 400-token cap, **-91.4%** packet, pinned anchors kept | **0** |
| `autofixDetect` (5-Language Detect) | **`0.164 ms`** | - | Auto-detects `ruff`, `eslint`, `biome`, `gofmt`, `rustfmt` | **0** |
| `hookBridgeDlp` (Pre-Bash Guard) | **`0.222 ms`** | - | Denied a fake AWS key; the stage runs under its timeout guard | **0** |
| `symbolQuery` (SQLite FTS5) | **`0.314 ms`** | `68.6 ms` | **1,000 symbols** across 100 files indexed in `92.73 ms` | **0** |
| `hybridMemory` (BM25 + 128d RRF) | **`0.49 ms` avg** | - | **100% Recall@3** (5 of 5 probes) across a frozen copy of the 10 `docs/guides/` files in `bench/recall-docs/` | **0** |
| `codemodRename` (AST Symbol Rename) | **`2.912 ms`** | - | Token-safe Python/JS rename + syntax check + atomic rollback | **0** |
| `loopBreaker` (Circuit Breaker) | **`3.267 ms`** | `73.4 ms` | Warned @ 3x, blocked @ 4x identical failures | **0** |
| `contextPack` (`<=1,200` cap) | **`23.61 ms`** | `88.6 ms` | **99.8% token offload** (`104,563` -> `207` est. tok) | **0** |
| `precommitScan` (DLP + Slop + Taint) | **`58.65 ms`** | - | Hunk-scoped staged diff + SQLite contract check | **0** |
| `blastRadius` (AST + Git Co-Change) | **`118.59 ms`** | `188.4 ms` | 1-hop + 2-hop callers + minimal test slicer | **0** |

---

## Track 6: Live MCP JSON-RPC 2.0 Protocol & Schema Tax

Spawns `boosters/sb_mcp_server.py` over real stdio pipes and executes `initialize` -> `tools/list` -> `tools/call`:

- **Tools exposed**: `2` (`shadibrain_list`, `shadibrain_run`) covering the 13 agent-facing engines (`hook-bridge` and `hooks` are host lifecycle commands).
- **Measured schema size**: `918` chars (**`230` est. tokens**) vs typical 48-tool multi-MCP stack (`~11,200` est. tokens) -> **-97.9% MCP schema tax**.
- **3-call live stdio round-trip**: **`125.1 ms`** (`callOk: true`).

---

## Track 7: Blind Behavioral Rule-Adherence Statistical Grader

`bench/grade.js` blind-labels two variant folders (`fx-good` vs `fx-bad`) as `X`/`Y` via seeded `mulberry32` PRNG (`seed=20261210`) across 12 behavioral scenarios and computes the exact two-sided binomial sign test:

$$p = \min\left(1,\ 2 \sum_{i=0}^{\min(a,b)} \binom{n}{i} 0.5^n\right)$$

- **Measured result**: **`12 / 12` wins**, `0` losses, `0` ties, **`p = 0.000488`** (statistically significant at `alpha = 0.05`).

---

## Track 8: Cross-Session Atomic Ledger & Lockfile Concurrency Stress

Executes **50 locked atomic `upsertEntry()` writes** with injected synthetic credentials:

- **Throughput**: `50` locked writes in **`51.6 ms`** (**`969 ops/sec`**).
- **Data & DLP Integrity**: **`0` corrupted files**, **`0` leaked credentials** (all redacted to `[REDACTED]`), SessionStart inject strictly bounded (`1,497 <= 1,500` chars).

---

## Track 9: Core Harness Modules & Local AST Code Graph

Measures the pure Node.js zero-dependency engines on the live `shadibrain` repository:

| Module | Operation Measured | Live Result | Integrity Proof |
| :--- | :--- | :---: | :--- |
| `graphify-local` | Full JS/TS/Python AST code-graph build (`75` files) | **`47.69 ms`** | `907` nodes, `3,815` edges |
| `graphify-local` | Warm incremental update (`mtimeMs` + `sha256` cache) | **`15.26 ms`** | `75 / 75` files reused from cache |
| `graphify-local` | Multi-hop directed BFS `shortestPath` | **`5.656 ms`** | Exact 2-hop path verified |
| `refine` | Full `apply` -> `promote` -> `show` -> `rollback` cycle | **`17.01 ms`** | `sha256` + `history.jsonl` tamper verified |
| `pm-manual` | `100x` `withFlag` + `withoutFlag` frontmatter round-trips | **`0.0027 ms/op`** | `0.267 ms` total, byte-preserving |
| `suggest` | `parsePorcelain` + deterministic `rankSuggestions` | **`0.195 ms`** | `5` deterministically ranked actions |
| `statusline` | Wide terminal statusline render | **`0.213 ms`** | Zero external spawns in pure format path |
| `precommit` | Husky hook `injectChain` + `stripChain` round-trip | **`0.113 ms`** | Byte-identical original hook restoration |

---

## Dollar estimate per session

[`bench/cost-estimate.js`](../../bench/cost-estimate.js) converts the token counts in `bench/results/latest.json` into an estimated dollar saving per Claude Code session. Every dollar figure in this section is an estimate, not a measured bill. Track 10 is the measured bill.

```bash
node bench/cost-estimate.js                         # claude-sonnet-5-5, 100 requests
node bench/cost-estimate.js --model claude-opus-5-5 --turns 40 --json
```

**Prices.** Claude list prices from <https://platform.claude.com/docs/en/about-claude/pricing>, retrieved 2026-12-16, in USD per million tokens:

| Model | Input | 5-minute cache write | Cache hit |
| :--- | ---: | ---: | ---: |
| `claude-sonnet-5-5` | $2.00 | $2.50 | $0.10 |
| `claude-opus-5-5` | $4.00 | $5.00 | $0.20 |

**Measured inputs** (from `latest.json`):

- Always-loaded context per request: `8,347` -> `652` tokens (Track 1).
- MCP tool schemas per request: `11,200` -> `230` tokens (Track 6). The `11,200` figure is a reference 48-tool stack, not a measurement of your setup.
- One full-repo discovery pass: `104,563` -> `232` tokens (Track 5, naive read compared with `pack` + `query`).
- Context evictor packet: `91.4%` smaller (Track 5).

**Session model** (change each one with a flag):

- `--turns 100`: model requests per session. The context and MCP savings (`18,665` tokens) apply to every request.
- `--discoveries 1`: full-repo discovery passes per session.
- `--history-tokens 20000`: history tokens compacted once per session by the context evictor.
- Output tokens do not change, so the estimate does not count them.
- With prompt caching, the per-request savings are billed once at the cache-write price and then at the cache-hit price. Discovery and evictor savings are billed once at the input price.
- The estimate does not count re-reads of discovery output in later requests, so it is a lower bound for that part.

**Result** with the defaults (every dollar figure below is an estimate):

| Model | Estimated saving (with prompt caching) | Estimated saving (without prompt caching) |
| :--- | ---: | ---: |
| `claude-sonnet-5-5` | $0.48 per session (estimate) | $3.98 per session (estimate) |
| `claude-opus-5-5` | $0.95 per session (estimate) | $7.96 per session (estimate) |

Claude Code uses prompt caching by default, so the first column is the realistic case. Track 2 uses older Sonnet-class rates (`$3.75` cache write, `$0.30` cache hit) and is kept unchanged so that earlier runs stay comparable. `tests/cost-estimate.test.js` checks the arithmetic.
