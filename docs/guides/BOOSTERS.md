# Zero-Token Boosters & MCP Server (`boosters/`)

## In Plain English

Normally, when an AI coding assistant wants to find a function, rename a variable across 10 files, format your code, or figure out which change broke a test, it reads whole files back and forth over the internet. That takes time and burns paid tokens on every round-trip.

**Zero-token boosters** are 12 small, fast helper programs that run directly on your own computer (pure Python 3.11+ standard library, zero extra packages to install). They answer those questions in milliseconds at **$0 AI cost** and hand the AI only the exact short answer it needs.

---

## The 12 Engines at a Glance

| Engine | CLI Command | What It Does (Plain & Technical) | Output Cap |
| :--- | :--- | :--- | :--- |
| **1. Symbol Index** | `shadibrain boost index [dirs]` | Builds a fast local table of contents for Python, JS/TS, Rust, and Go code in SQLite FTS5 (`mtime`-tracked) | Incremental |
| **2. Symbol Query** | `shadibrain boost query <term>` | Sub-millisecond code lookup (`file:line [kind] name \| signature`) instead of slow repo-wide reads | Top 15 hits |
| **3. Blast Radius** | `shadibrain boost blast [files]` | Shows every file and test affected before you edit a module (AST reverse deps + Git co-change history) | Compact summary |
| **4. Context Pack** | `shadibrain boost pack --brief "..."` | Builds a compact cheat-sheet (test command, `git status`, key signatures) before spawning a subagent | Strictly <=1,200 chars |
| **5. Contract Oracle** | `shadibrain boost contracts snapshot\|diff` | Alerts you when an edit breaks public function signatures, TypeScript interfaces, or JSON config shapes | Diff report |
| **6. Hybrid Memory** | `shadibrain boost memory index\|query` | Searches past docs and notes by meaning + keywords (SQLite FTS5 BM25 + 128-dim vector RRF + recency decay) | Top 6 hits |
| **7. Loop Breaker** | `shadibrain boost loop --session ...` | Stops an AI stuck repeating the same broken fix (warns at 3x identical error, blocks at 4x or 5x edit thrash) | JSON verdict |
| **8. Cache Guard** | `shadibrain boost cache-audit` | Checks that startup hooks stay byte-identical so your provider's prompt-cache discount never breaks | JSON audit |
| **9. Autofix** | `shadibrain boost autofix fix\|detect\|squeeze` | Auto-detects project linters (`ruff`, `eslint`, `biome`, `gofmt`, `rustfmt`), formats files, and shrinks noisy error logs | Squeezed errors |
| **10. AST Codemod** | `shadibrain boost codemod --op ...` | Performs safe multi-file refactors (`rename-symbol`, `add-import`, `guard-clause`, `replace-import`, `rename-kwarg`) with syntax checks and atomic rollback | Diff / JSON |
| **11. Staged Pre-Commit** | `shadibrain boost precommit [--cwd .]` | Scans staged git diffs for leaked secrets, swallowed errors, weakened tests, and source->sink taint flows (with hunk scoping and `# shadibrain-allow:` directives) | Pass / Block |
| **12. Shadow Sandbox** | `shadibrain boost sandbox slop\|preflight\|bisect` | Runs anti-slop checks, isolated temp-worktree preflight tests, and automatic `O(log H)` hunk bisect to pinpoint the exact edit that broke tests | Verdict / Culprit |

*(Plus `shadibrain boost skills --prompt "..."` for zero-token dynamic subagent skill matching.)*

## Stdio MCP Server (226 Tokens Total Schema)

Typical MCP servers register 20 to 60 verbose JSON tool schemas, consuming 5,000 to 11,200 input tokens on every turn before you even type a prompt.

`boosters/sb_mcp_server.py` solves MCP schema bloat with a **2-tool multiplexer** (**226 tokens** total schema, **-98.0%** vs a typical multi-server stack):

1. `shadibrain_list`: Returns the command directory for all 12 boosters.
2. `shadibrain_run`: Executes `{ cmd, args, cwd }` locally at 0 cloud tokens, capping stdout at `6,000` chars so no tool response can ever poison the context window.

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
