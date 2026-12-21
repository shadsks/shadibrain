# Zero-Token Boosters & MCP Server (`boosters/`)

Normally, when an AI coding assistant wants to find a function, rename a variable across 10 files, format your code, or figure out which change broke a test, it reads whole files back and forth over the internet. That takes time and burns paid tokens on every round-trip.

**Zero-token boosters** are 25 small, fast helper engines that run directly on your own computer (pure Python 3.11+ standard library, zero extra packages to install). They answer those questions in milliseconds at **$0 AI cost** and hand the AI only the exact short answer it needs.

### The newest boosters, in plain words

- **Bandit Router** upgrades the static `route-matrix.json` chain with local UCB1 and Beta-Bernoulli Thompson Sampling. It starts from `route-matrix.json` priors on cold start, records pass/fail outcomes with exponential decay in the user runtime directory, and shifts toward models with better quality-per-cost as evidence accumulates.
- **Brief Compiler** turns a raw task brief into a compact `<worker-ir>` packet strictly under 8,000 chars (default 1,800). It attaches AST blast radius, line-ranged symbol maps, and validated `Done when`, `Never touch`, and `Stop if` clauses, trimming optional sections before cutting core contract fields.
- **Hook Bridge** runs local checks before and after tool calls. Before the AI writes a file or runs a command, the bridge scans for leaked passwords and keys and denies the call if it finds one. Afterward, it formats the file and warns when the AI repeats the same failing edit. Each stage runs under a timeout guard so a stalled check cannot block a session.
- **Universal Hooks** translates lifecycle hook payloads across hosts. Claude Code, Cursor, and Google Antigravity each use a different event schema. This booster normalizes each host's event into one bridge stage and formats the response in the host's expected schema.
- **Context Evictor** compacts long session transcripts to fit a token cap. It retains the current task, pinned rules, and unresolved errors while dropping stale items such as superseded file reads and resolved errors first.

---

## The 25 Engines at a Glance

| Engine | CLI Command | What It Does (Plain & Technical) | Output Cap |
| :--- | :--- | :--- | :--- |
| **1. Symbol Index** | `shadibrain boost index [dirs]` | Builds a local SQLite FTS5 symbol index for Python, JS/TS, Rust, and Go code (`mtime`-tracked) | Incremental |
| **2. Symbol Query** | `shadibrain boost query <term>` | Sub-millisecond code lookup (`file:line [kind] name \| signature`) instead of slow repo-wide reads | Top 15 hits |
| **3. Blast Radius** | `shadibrain boost blast [files]` | Shows every file and test affected before you edit a module (AST reverse deps + Git co-change history) | Compact summary |
| **4. Context Pack** | `shadibrain boost pack --brief "..."` | Builds a compact context summary (test command, `git status`, key signatures) before spawning a subagent | Strictly <=1,200 chars |
| **5. Contract Oracle** | `shadibrain boost contracts snapshot\|diff` | Alerts you when an edit breaks public function signatures, TypeScript interfaces, or JSON config shapes | Diff report |
| **6. Hybrid Memory** | `shadibrain boost memory index\|query` | Searches past docs and notes by meaning + keywords (SQLite FTS5 BM25 + 128-dim vector RRF + recency decay) | Top 6 hits |
| **7. Loop Breaker** | `shadibrain boost loop --session ...` | Stops an AI stuck repeating the same broken fix (warns at 3x identical error, blocks at 4x or 5x edit thrash) | JSON verdict |
| **8. Cache Guard** | `shadibrain boost cache-audit` | Checks that startup hooks stay byte-identical so your provider's prompt-cache discount never breaks | JSON audit |
| **9. Skill Match** | `shadibrain boost skills --prompt "..."` | Zero-token TF-IDF/keyword matcher that selects only the relevant subagent skills for a prompt | Top K skills |
| **10. Autofix** | `shadibrain boost autofix fix\|detect\|squeeze` | Auto-detects project linters (`ruff`, `eslint`, `biome`, `gofmt`, `rustfmt`), formats files, and shrinks noisy error logs | Squeezed errors |
| **11. AST Codemod** | `shadibrain boost codemod --op ...` | Performs safe multi-file refactors (`rename-symbol`, `add-import`, `guard-clause`, `replace-import`, `rename-kwarg`) with syntax checks and atomic rollback | Diff / JSON |
| **12. Staged Pre-Commit** | `shadibrain boost precommit [--cwd .]` | Scans staged git diffs for leaked secrets, swallowed errors, weakened tests, and source->sink taint flows (with hunk scoping and `# shadibrain-allow:` directives) | Pass / Block |
| **13. Shadow Sandbox** | `shadibrain boost sandbox slop\|preflight\|bisect` | Runs anti-slop checks, isolated temp-worktree preflight tests, and automatic `O(log H)` hunk bisect to pinpoint the exact edit that broke tests | Verdict / Culprit |
| **14. Hook Bridge** | `shadibrain boost hook-bridge <stage>` | Lifecycle hook adapter (stdin JSON in, Claude Code hook JSON out, exit code always `0`): secret DLP before edits and shell commands, autofix and loop breaker after them, diff slop gate on stop. Every stage runs under a timeout guard | `2,400` chars context |
| **15. Universal Hooks** | `shadibrain boost hooks <host> <event>` | Cross-host dispatcher for `claude`, `antigravity` (`agy`), `cursor` and `generic` hosts. Normalizes each native event to one bridge stage and renders the answer in the host's own schema | Host JSON |
| **16. Context Evictor** | `shadibrain boost evict [--max-tokens N] [--query "..."]` | Builds a `<continuation-packet>` from a session transcript under a token cap: pinned anchors, LRU recency, kind weights and query relevance decide what stays | Default `1,400` tokens |
| **17. Bandit Router** | `shadibrain boost bandit pick\|record\|leaderboard\|reset` | Empirical UCB1 and Thompson Sampling model-route optimizer seeded from `src/router/route-matrix.json` priors with recency decay and user-dir state persistence | JSON / ranked chain |
| **18. Brief Compiler** | `shadibrain boost brief --brief "..." [--validate FILE]` | Compiles compact `<worker-ir>` briefs with AST symbol maps, blast radius, and `Done when`/`Never touch`/`Stop if` schema validation | Default `1,800` chars (`<8k` hard cap) |
| **19. Graph Daemon** | `shadibrain boost graph-daemon index\|query\|serve\|status\|stop` | Incremental AST symbol & import-edge file-watcher daemon with atomic pidfile lock, stale-PID recovery, and `127.0.0.1` JSON health socket | JSON / hits |
| **20. Nervous System** | `shadibrain boost nervous tick\|status\|alerts\|daemon` | Periodic drift, budget, memory-staleness, and repo-health tick engine with configurable alert thresholds and quiet-mode exponential backoff | JSON tick |
| **21. Telemetry** | `shadibrain boost telemetry record\|summary\|compact\|export` | Privacy-first local JSONL token & latency metrics store with PII/secret stripping, compaction rollups, percentiles, and CSV/JSON export | JSON / CSV |
| **22. Replay Bench** | `shadibrain boost replay [--prompts FILE] [--compare BASE]` | Deterministic session-trace replay & skill-listing footprint auditor measuring exact char savings and SHA-256 `inputDigest` repeatability | JSON report |
| **23. Auto Refine** | `shadibrain boost auto-refine mine\|distill\|status` | Post-run workflow n-gram & loop-breaker failure-cluster extractor emitting schema-valid `shadibrain refine` proposals and macro drafts | JSON / drafts |
| **24. Inkling Jobs** | `shadibrain boost inkling-jobs enqueue\|list\|cancel\|drain\|status` | Persistent SQLite priority task queue with RAM-load guard (`<75%`) and optional local Inkling housekeeping (`compile-clips`, `commit-draft`) | JSON queue |
| **25. Inkling Triage** | `shadibrain boost inkling-triage classify\|pre-review\|fuzz\|qcache` | Deterministic `P0`-`P3` issue/task classifier, pre-review diff scanner, Python/JS boundary fuzz matrix generator, and git-tree Q&A cache | JSON triage |

## Stdio MCP Server (245 Tokens Total Schema)

Typical MCP servers register 20 to 60 verbose JSON tool schemas, consuming 5,000 to 11,200 input tokens on every turn before you even type a prompt.

`boosters/sb_mcp_server.py` solves MCP schema bloat with a **2-tool multiplexer** (**245 tokens** total schema, strictly under the `350`-token ceiling, **-97.8%** vs a typical multi-server stack):

1. `shadibrain_list`: Returns the command directory for all 25 boosters.
2. `shadibrain_run`: Executes `{ cmd, args, cwd }` locally at 0 cloud tokens, capping stdout at `6,000` chars so no tool response can ever poison the context window.

The `cmd` schema advertises all 25 booster commands. Every booster child process starts with stdin set to an empty stream (`DEVNULL`), so a booster that reads stdin can never block on, or read from, the server's JSON-RPC stream.

### Manual Claude Code MCP Registration

`shadibrain init --profile standard` wires this automatically into `~/.claude/settings.json`. To wire it manually:

```json
{
  "mcpServers": {
    "shadibrain-boosters": {
      "command": "python",
      "args": ["/absolute/path/to/shadibrain/boosters/sb_mcp_server.py"]
    }
  }
}
```

## Example Workflows

### Pre-Edit Impact Analysis (Zero Tokens)
```bash
shadibrain boost blast src/core/lib.js --cwd .
```
Output shows exact 1-hop and 2-hop callers, historical git co-change percentages, and the exact subset of test files to run.

### Catch Breaking API Changes Before Tests Even Run
```bash
shadibrain boost contracts snapshot --cwd .
# ... edit files ...
shadibrain boost contracts diff --cwd .
```
Exits `2` if a required parameter was added, a return type changed, or an exported schema field was removed.

### Safe Multi-File Refactor & Isolated Failure Bisect (Zero Tokens)
```bash
# Preview a token-safe symbol rename across Python and JS/TS without touching comments or strings
shadibrain boost codemod --cwd . --op rename-symbol --from oldName --to newName --dry-run

# Scan staged git changes for secrets, swallowed errors, and taint flows
shadibrain boost precommit --cwd . --strict-taint

# Run anti-slop + syntax + impacted tests inside a clean isolated temp git worktree
shadibrain boost sandbox preflight --cwd . --isolated

# Pinpoint the exact edit hunk that broke a failing test in O(log H) runs
shadibrain boost sandbox bisect --cwd . --cmd "python -m unittest"
```

### Trim a Long Session Into a Continuation Packet (Zero Tokens)
```bash
# Newest transcript under the Claude config dir, capped at 900 tokens, biased toward "auth"
shadibrain boost evict --max-tokens 900 --query "auth middleware" --out handoff.md

# Machine-readable report: reduction %, pinned and evicted counts, open errors
shadibrain boost evict --transcript session.jsonl --json
```

---

## Pipelines

Each pipeline is a fixed sequence of local steps. No step calls a model, and every step that starts a child process has a timeout.

### Autofix pipeline (`boost autofix`)

1. **Detect.** `autofix detect <file>` maps the file to one tool: `ruff` (Python), `gofmt` (Go), `rustfmt` (Rust), and for JS/TS the project's own `biome` or `eslint` config first, then an installed default.
2. **Fix.** `autofix fix <files>` runs that tool in fix mode with a timeout. A missing tool is a skip, never an error.
3. **Squeeze.** The remaining lint output, or any long log on stdin (`autofix squeeze`), shrinks to the few lines that name a file, a line and an error.

In plain words: it formats the file the way your project already wants, then shows only the errors that still matter.

### AST codemod pipeline (`boost codemod`)

1. **Parse.** Read the operation from `--op` flags or a JSON `--spec`. Python files go through the `ast` and `tokenize` modules; JS/TS files go through a lexer-aware scanner that skips strings, templates and comments.
2. **Plan.** Compute every edit in memory. `--dry-run` stops here and prints the diff.
3. **Check.** Syntax-check each edited file (`ast.parse` for Python, a JSON parse, a delimiter and string check for JS/TS). One error cancels the whole batch.
4. **Write.** Write all files, or roll all of them back. No half-applied refactor stays on disk.

In plain words: a find-and-replace that understands code, so it renames `getUser` without touching the word in a comment, and it changes all files or none.

### Shadow sandbox pipeline (`boost sandbox`)

1. **Slop.** `sandbox slop` scans the diff for leaked secrets, swallowed errors, weakened tests, suppressed checks, stubs and TODOs, and em dashes in added lines.
2. **Preflight.** `sandbox preflight --isolated` copies the change into a temporary git worktree, then runs a syntax check and only the impacted tests. Your working tree stays untouched.
3. **Bisect.** `sandbox bisect --cmd "<test command>"` splits a failing diff into hunks and binary-searches them in `O(log H)` runs to find the hunk that breaks the tests.

In plain words: it tests your change in a scratch copy of the project and, when something breaks, points at the exact edit that did it.

### Hook bridge pipeline (`boost hook-bridge` and `boost hooks`)

```text
host event (stdin JSON)
  -> sb_universal_hooks: normalize the host's native event to one canonical stage
  -> sb_hook_bridge.run_stage: run the stage handler in a guarded thread under its timeout
       pre-edit / pre-bash   secret DLP scan            -> deny on a hardcoded credential
       post-edit             autofix + loop breaker     -> context note
       post-bash             loop breaker + squeeze     -> context note
       stop                  slop scan of `git diff HEAD` -> block on critical findings
  -> render the result in the host's schema (stdout JSON, exit code 0)
```

| Stage | Default timeout | On crash or timeout |
| :--- | :--- | :--- |
| `pre-edit`, `pre-bash` | 3 s | **Fail closed**: deny, with the reason |
| `post-bash` | 4 s | Fail open: allow silently |
| `post-edit`, `stop` | 8 s | Fail open: allow silently |

- `SHADIBRAIN_HOOK_TIMEOUT=<seconds>` overrides every stage timeout (maximum `60`).
- `SHADIBRAIN_HOOK_FAIL_CLOSED=<stage,stage>` picks the fail-closed stages. An empty value fails open everywhere.
- When a stage times out, the bridge kills the whole child process tree it started (`killpg` on POSIX, `taskkill /T` on Windows). No formatter or `git` process stays behind.
- Invalid, empty, or deeply nested stdin JSON becomes `{}`, which is a silent allow. `SHADIBRAIN_BOOSTERS=0` turns every stage off.

```bash
# Claude Code: one bridge stage per hook (payload on stdin)
python boosters/sb_hook_bridge.py pre-bash

# Cursor, Antigravity or any other host: one dispatcher for every event
python boosters/sb_universal_hooks.py cursor before-shell
python boosters/sb_universal_hooks.py agy pre-tool
```

In plain words: one set of safety checks, plugged into every AI tool you use, that can never freeze your session and blocks an action only when a check proves it unsafe or a pre-action check cannot finish.

---

## Local AST Code Graph (`shadibrain graph`) vs Symbol Index (`shadibrain boost query|blast`)

ShadiBrain includes two complementary zero-token code intelligence engines. Choosing the right one avoids redundant scans and gives faster, tighter context:

| Dimension | `shadibrain graph` (`src/memory/graphify-local.js`) | `shadibrain boost query\|blast` (`boosters/sb_boost.py`) |
| :--- | :--- | :--- |
| **Runtime** | Pure Node.js (zero dependencies, works without Python) | Python 3.11+ stdlib + SQLite FTS5 |
| **Languages** | JavaScript, TypeScript, Python | Python, JS/TS, Rust, Go |
| **Primary Data Model** | Directed property graph (`graphify-out/graph.json`): `defines`, `imports`, `calls`, `extends` | FTS5 BM25 symbol table + git temporal co-change matrix |
| **Cache Strategy** | Incremental `.graph-cache.json` (`mtimeMs` + `size` fast-path, `sha256` hash reuse on touch, delete pruning) | SQLite `mtime` incremental table |
| **Best For** | Multi-hop call/import shortest paths (`graph path A B`), inheritance trees, and explaining a concept's neighborhood (`graph explain X`) | Sub-10ms fuzzy symbol lookup (`boost query`), historical git co-change blast radius (`boost blast`), and Rust/Go repos |
| **Artifact Output** | Shareable `graphify-out/graph.json` + `GRAPH_REPORT.md` hub summary | Local SQLite cache under `.shadibrain/` |

### When to Use Which

- **Use `shadibrain boost query <term>`** when you need to jump straight to a symbol definition across JS/TS/Python/Rust/Go with BM25 ranking.
- **Use `shadibrain boost blast <file>`** before editing a shared module when git co-change history and exact impacted test slicing matter.
- **Use `shadibrain graph`** when tracing **how A reaches B across multiple hops**, inspecting class/interface `extends` hierarchies, or working in a Node-only environment where Python is unavailable.

### Local AST Code Graph Workflow

```bash
# Full build (writes graphify-out/graph.json, GRAPH_REPORT.md, and .graph-cache.json)
shadibrain graph build --cwd .

# Incremental update after edits (reuses unchanged files via mtime/size and SHA-256)
shadibrain graph update --cwd .

# Query nodes with 1-hop incoming/outgoing neighbors
shadibrain graph query atomicWrite --limit 5

# Shortest directed call/import path between two symbols or files
shadibrain graph path runDoctor atomicWrite

# Explain one concept (defines, imports, callers, callees, inheritance)
shadibrain graph explain withFlag
```
