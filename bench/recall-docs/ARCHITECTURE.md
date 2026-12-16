# Architecture Deep Dive

shadibrain is built around one thesis: **stop asking an LLM to obey critical engineering invariants in prose when you can enforce them deterministically in <1ms of local code.**

![shadibrain Architecture](../assets/diagram-architecture.svg)

## 1. Why Deterministic Hooks Beat Prompt Hope

Most coding-agent setups accumulate massive `CLAUDE.md` and `rules/*.md` files full of warnings like *"Never run `git push --force`"*, *"Never commit API keys"*, or *"Don't get stuck retrying the same failing command"*. This approach fails in three measurable ways:

1. **Probabilistic compliance**: Under long-context pressure, models drift and violate soft prose constraints.
2. **Every-turn token tax**: Unconditional markdown files and bloated MCP tool schemas eat 4,000 to 15,000+ input tokens on every session start and every subagent spawn.
3. **Cache invalidation**: Unchecked hooks that inject timestamps, dynamic counts, or volatile state at `SessionStart` silently bust prompt-cache prefixes, multiplying API cost by 5x to 10x.

shadibrain replaces prose hope with three deterministic planes:

- **Context & Budget Plane** (`src/core/budget.js`, `src/core/skill-router.js`, `boosters/sb_cache_guard.py`): Audits exact unconditional character/token injection, caps hook output below Claude Code's 10,000-char truncation ceiling (`9,500` chars), and verifies byte-for-byte SessionStart determinism.
- **Deterministic Guard Plane** (`src/guards/`): Enforces safety, DLP, lint, loop-breaking, and verification directly on Claude Code lifecycle hooks (`UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `SubagentStop`).
- **Zero-Token Booster Plane** (`boosters/`): Offloads high-frequency repo discovery (symbol lookup, AST reverse-dependency blast radius, git co-change coupling, pre-spawn context packing, contract drift diffing, and hybrid BM25+vector memory search) to local Python 3.11+ stdlib scripts exposed via a single ~220-token MCP server.

## 2. Fail-Open Hooks, Fail-Closed Safety Rules

A harness that breaks your workflow gets uninstalled on day one. shadibrain separates **transport errors** from **policy decisions**:

- **Transport / harness errors fail open**: If Claude Code sends malformed JSON, empty stdin, or times out (>1,500 ms), hooks log a diagnostic line to `stderr`, exit `0`, and allow the call so your terminal is never deadlocked.
- **Safety parser limits fail closed**: Inside `bash-guard.js`, if a shell command nests subshells (`sh -c "bash -c ..."`) deeper than `MAX_DEPTH = 8`, the parser throws `TooDeep` and returns `permissionDecision: "deny"` rather than blindly skipping uninspected code.
- **Deny always beats Ask**: In chained commands like `git reset --hard && rm -rf /`, the analyzer walks the entire command list and lets any `deny` verdict override earlier `ask` verdicts.

## 3. Prompt-Cache Prefix Math

Modern LLM APIs cache long prompt prefixes when leading bytes match identically across turns. If a `SessionStart` hook prints `Current time: 11:14:22` or an unstabilized file list, every subsequent turn pays full cache-write rates instead of discounted cache-read rates.

shadibrain enforces cache hygiene in two ways:
1. `skill-router.js` emits constant, byte-deterministic text on `SessionStart`.
2. `shadibrain doctor` and `shadibrain boost cache-audit` execute SessionStart hooks twice back-to-back and assert `stdout_run_1 === stdout_run_2`.

## 4. Concurrency, Atomic Writes & Portability

- **Atomic file writes (`src/core/lib.js`)**: All config, gate state, and task ledger writes go to a PID+nonce `.tmp` file in the same directory followed by `fs.renameSync()`, ensuring concurrent readers never observe partial JSON or truncated Markdown.
- **Cross-platform lockfiles (`withLock`)**: Uses `fs.openSync(lock, 'wx')` (`O_EXCL`) with automatic stale-lock recovery (`5s`) and Windows `EPERM`/`EACCES` retry handling.
- **Zero runtime dependencies**: Every JS file runs on pure Node.js 18+ stdlib; every booster runs on pure Python 3.11+ stdlib (including built-in `sqlite3` FTS5 and `ast`). No supply-chain bloat, no native binary compilation issues, identical behavior on Linux, macOS, and Windows.

## 5. Live Statusline & Privacy-First Session Capture

- **Statusline (`src/core/statusline.js`)**: Reads Claude Code hook JSON from stdin (`model`, `context_window.used_percentage`, `cwd`), inspects `.git/HEAD` directly (supporting standard repos, detached HEADs, and git worktree pointer files), evaluates always-loaded injection budget in fast `skipHooks` mode, and optionally appends provider-health/cache telemetry. Adapts deterministically to wide (`>= 80` cols) vs compact (`< 80` cols) terminals.
- **Opt-In Session Capture (`src/core/session-capture.js`)**: Disabled by default (`memory.sessionCapture: false`). When enabled via `--session-capture` or `obsidian-vault`, it streams JSONL transcripts line-by-line on `SessionEnd` / `PreCompact` with zero LLM calls and enforces four privacy guarantees:
  1. **15-pattern DLP redaction**: Runs `redact()` across the full markdown summary before atomic write so API keys, JWTs, private keys, bearer tokens, URL credentials, and personal emails are replaced with `[REDACTED]`.
  2. **Command heads only**: Records only the executable name (e.g. `git (3)`), stripping quotes, env vars, and all command arguments so flags and secrets never touch disk.
  3. **Paths only, never file contents**: Records edited file paths without storing `Write`/`Edit` file bodies or diffs.
  4. **Bounded retention & fail-open execution**: Rotates notes per project via `memory.maxSessionNotes` (default `50`), links idempotently from Obsidian daily notes when a vault is configured, and exits `0` on missing transcripts or malformed JSON.
