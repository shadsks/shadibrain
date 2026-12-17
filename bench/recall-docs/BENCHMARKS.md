# Benchmarks & Methodology (9-Track Offline + Live A/B Suite)

## Plain-English Reading Guide

New to AI engineering benchmarks? Here is what the main terms on this page mean in everyday language:

- **Tokens:** The units AI models charge by (roughly 1 token = 4 characters of English or code). Fewer wasted tokens means lower bills and faster replies.
- **Zero-Token:** Work handled locally by your own computer's CPU instead of paying a cloud AI model to do it.
- **Prompt-Cache Savings:** AI providers give a ~90% discount when the start of your conversation stays identical from turn to turn. ShadiBrain prevents hidden changes from accidentally cancelling that discount.
- **p95 Latency (`0.022 ms`):** 95 out of 100 checks finish in 0.022 milliseconds (over 4,000 times faster than the blink of an eye).
- **Recall@3 (`80%`):** When searching your docs, the right answer showed up in the top 3 results for 4 of 5 test questions. The miss: the boosters guide still ranks first by keyword match, but it grew long enough that its meaning-match score fell below the cutoff, so documents that match both ways rank above it.
- **DLP (Data Loss Prevention):** Automatic scanning that stops passwords, API keys, and private tokens from accidentally leaking into code.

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
- **Latency**: `p50 = 0.009 ms` | **`p95 = 0.022 ms`** | `p99 = 0.036 ms` | `max = 0.082 ms`
- **Sustained throughput**: **350,792 commands / sec**

---

## Track 4: DLP Secret Scanner & 1 MB ReDoS-Free Throughput

- **Credential catch rate**: **13 / 13 families (100.0%)** (RSA Private Key, JWT, GitHub PAT, `sk-`, Stripe, AWS AKIA, Slack, Google API/OAuth, npm token, Bearer token, URL credentials, generic secret assignment).
- **Benign engineering traps**: **0 / 10 false positives** (including `process.env`, `os.environ`, `[REDACTED]`, `Bearer [REDACTED]`, shell vars).
- **1 MB synthetic source scan**: **`7.32 ms`** (**`136.6 MB/s`**), `0` false positives, linear regex runtime (zero ReDoS).

---

## Track 5: 17 Zero-Token Boosters (In-Process Core + 1,000-Symbol Scale + Recall@3)

Measures BOTH pure in-process algorithm latency (what persistent MCP/library callers pay) and cold-start CLI subprocess wall time (including Python interpreter boot on Windows):

![shadibrain core engine latency](../assets/chart-latency.svg)

| Zero-Token Engine | In-Process Core Latency | Cold CLI Subprocess | Scale / Quality Proof | Cloud Tokens |
| :--- | :---: | :---: | :--- | :---: |
| `sandboxSlop` (Anti-Slop Diff Scan) | **`0.035 ms`** | - | Clean verdict on staged diff (`pass`/`fail`) | **0** |
| `skillMatch` (Dynamic Router) | **`0.040 ms`** | - | Subagent capability narrowing | **0** |
| `contractDiff` (AST + Schema) | **`0.093 ms`** | `125.9 ms` | Caught injected required param & return type break | **0** |
| `evictorPrune` (LRU + Relevance) | **`0.112 ms`** | - | 42 entries to a 400-token cap, **-91.4%** packet, pinned anchors kept | **0** |
| `universalDispatch` (Cross-Host Hooks) | **`0.149 ms`** | - | Generic `pre-tool` event normalized to a bridge stage and rendered back | **0** |
| `autofixDetect` (5-Language Detect) | **`0.170 ms`** | - | Auto-detects `ruff`, `eslint`, `biome`, `gofmt`, `rustfmt` | **0** |
| `hookBridgeDlp` (Pre-Bash Guard) | **`0.246 ms`** | - | Denied a fake AWS key; the stage runs under its timeout guard | **0** |
| `symbolQuery` (SQLite FTS5) | **`0.318 ms`** | `77.9 ms` | **1,000 symbols** across 100 files indexed in `99.77 ms` | **0** |
| `hybridMemory` (BM25 + 128d RRF) | **`0.48 ms` avg** | - | **80% Recall@3** (4 of 5 probes) across all 10 real `docs/guides/` files | **0** |
| `codemodRename` (AST Symbol Rename) | **`3.110 ms`** | - | Token-safe Python/JS rename + syntax check + atomic rollback | **0** |
| `loopBreaker` (Circuit Breaker) | **`3.778 ms`** | `69.5 ms` | Warned @ 3x, blocked @ 4x identical failures | **0** |
| `contextPack` (`<=1,200` cap) | **`24.33 ms`** | `88.8 ms` | **99.8% token offload** (`103,147` -> `211` est. tok) | **0** |
| `precommitScan` (DLP + Slop + Taint) | **`58.12 ms`** | - | Hunk-scoped staged diff + SQLite contract check | **0** |
| `blastRadius` (AST + Git Co-Change) | **`116.78 ms`** | `186.4 ms` | 1-hop + 2-hop callers + minimal test slicer | **0** |

---

## Track 6: Live MCP JSON-RPC 2.0 Protocol & Schema Tax

Spawns `boosters/sb_mcp_server.py` over real stdio pipes and executes `initialize` -> `tools/list` -> `tools/call`:

- **Tools exposed**: `2` (`shadibrain_list`, `shadibrain_run`) covering the 15 agent-facing engines (16 command names; `hook-bridge` and `hooks` are host lifecycle commands).
- **Measured schema size**: `950` chars (**`238` est. tokens**) vs typical 48-tool multi-MCP stack (`~11,200` est. tokens) -> **-97.9% MCP schema tax**.
- **3-call live stdio round-trip**: **`127.9 ms`** (`callOk: true`).

---

## Track 7: Blind Behavioral Rule-Adherence Statistical Grader

`bench/grade.js` blind-labels two variant folders (`fx-good` vs `fx-bad`) as `X`/`Y` via seeded `mulberry32` PRNG (`seed=20261210`) across 12 behavioral scenarios and computes the exact two-sided binomial sign test:

$$p = \min\left(1,\ 2 \sum_{i=0}^{\min(a,b)} \binom{n}{i} 0.5^n\right)$$

- **Measured result**: **`12 / 12` wins**, `0` losses, `0` ties, **`p = 0.000488`** (statistically significant at `alpha = 0.05`).

---

## Track 8: Cross-Session Atomic Ledger & Lockfile Concurrency Stress

Executes **50 locked atomic `upsertEntry()` writes** with injected synthetic credentials:

- **Throughput**: `50` locked writes in **`53.0 ms`** (**`943 ops/sec`**).
- **Data & DLP Integrity**: **`0` corrupted files**, **`0` leaked credentials** (all redacted to `[REDACTED]`), SessionStart inject strictly bounded (`1,497 <= 1,500` chars).

---

## Track 9: Core Harness Modules & Local AST Code Graph

Measures the pure Node.js zero-dependency engines on the live `shadibrain` repository:

| Module | Operation Measured | Live Result | Integrity Proof |
| :--- | :--- | :---: | :--- |
| `graphify-local` | Full JS/TS/Python AST code-graph build (`75` files) | **`47.12 ms`** | `886` nodes, `3,685` edges |
| `graphify-local` | Warm incremental update (`mtimeMs` + `sha256` cache) | **`15.79 ms`** | `75 / 75` files reused from cache |
| `graphify-local` | Multi-hop directed BFS `shortestPath` | **`2.984 ms`** | Exact 2-hop path verified |
| `refine` | Full `apply` -> `promote` -> `show` -> `rollback` cycle | **`48.07 ms`** | `sha256` + `history.jsonl` tamper verified |
| `pm-manual` | `100x` `withFlag` + `withoutFlag` frontmatter round-trips | **`0.0033 ms/op`** | `0.333 ms` total, byte-preserving |
| `suggest` | `parsePorcelain` + deterministic `rankSuggestions` | **`0.209 ms`** | `5` deterministically ranked actions |
| `statusline` | Wide terminal statusline render | **`0.211 ms`** | Zero external spawns in pure format path |
| `precommit` | Husky hook `injectChain` + `stripChain` round-trip | **`0.114 ms`** | Byte-identical original hook restoration |
