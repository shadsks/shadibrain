# Zero-Token Boosters & MCP Server (`boosters/`)

Every time a coding agent runs broad recursive greps or reads 15 full files to find callers, check types, or understand repo state, it burns tens of thousands of cloud input tokens and multiple round-trip seconds.

shadibrain ships **8 deterministic, CPU-only Python 3.11+ stdlib engines** (zero pip dependencies) that answer those exact questions locally in **~80 to 125 ms** at **0 LLM tokens**.

## The 8 Engines at a Glance

| Engine | CLI Command | What It Does | Output Cap |
| :--- | :--- | :--- | :--- |
| **1. Symbol Index** | `shadibrain boost index [dirs]` | Incrementally indexes Python, JS/TS, Rust, Go definitions into SQLite FTS5 (`mtime`-tracked) | Incremental |
| **2. Symbol Query** | `shadibrain boost query <term>` | Sub-10ms BM25-ranked symbol search (`file:line [kind] name \| signature`) | Top 15 hits |
| **3. Blast Radius** | `shadibrain boost blast [files]` | Combines AST reverse dependencies (1-hop & 2-hop) + Git temporal co-change + impacted test slicer | Compact summary |
| **4. Context Pack** | `shadibrain boost pack --brief "..."` | Extracts test runner cmd, compact `git status -sb`, and AST/regex signatures for files in a brief | Strictly <=1,200 chars |
| **5. Contract Oracle** | `shadibrain boost contracts snapshot\|diff` | Snapshots Python AST signatures, TS interfaces, and JSON schema trees; flags `BREAKING` vs `ADDITIVE` drift | Diff report |
| **6. Hybrid Memory** | `shadibrain boost memory index\|query` | SQLite FTS5 BM25 + 128-dim blake2b subword vector Reciprocal Rank Fusion (RRF) with exponential recency decay | Top 6 hits |
| **7. Loop Breaker** | `shadibrain boost loop --session ...` | Hashes normalized errors (stripping line numbers, hex addrs, timestamps); warns @ 3x, blocks @ 4x or 5x edit thrash | JSON verdict |
| **8. Cache Guard** | `shadibrain boost cache-audit` | Runs SessionStart hooks twice back-to-back and diffs stdout to guarantee prompt-cache prefix stability | JSON audit |

*(Plus `shadibrain boost skills --prompt "..."` for zero-token dynamic subagent skill matching.)*

## Stdio MCP Server (~220 Tokens Total Schema)

Typical MCP servers register 20 to 60 verbose JSON tool schemas, consuming 5,000+ input tokens on every turn before the user even types a prompt.

`boosters/sb_mcp_server.py` solves MCP schema bloat with a **2-tool multiplexer** (~220 tokens total schema):

1. `shadibrain_list`: Returns the command directory for all 8 boosters.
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
