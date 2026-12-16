# ShadiBrain CLI Workflows: `suggest` and `pm-manual`

Two zero-dependency, zero-token CLI utilities help keep day-to-day agent sessions focused and under budget:

1. **`shadibrain suggest`** inspects local git state, context-injection budget, and offline action logs (`actions.jsonl`) to rank deterministic next actions and surface repeated tool workflows worth promoting into skills.
2. **`shadibrain pm-manual`** enforces `disable-model-invocation: true` in cached plugin `SKILL.md` and `commands/*.md` frontmatter so large plugin packs stay out of unconditional session context while remaining invocable on demand via `/plugin:name`.

---

## 1. Contextual Next-Action Advisor (`shadibrain suggest`)

### Quick Usage

```bash
# Rank next actions for the current repository
shadibrain suggest

# Inspect a specific repository and return structured JSON
shadibrain suggest --cwd /path/to/repo --limit 5 --json

# Skip context-budget inspection (pure git + action-log mode)
shadibrain suggest --no-budget

# Mine offline repeated tool sequences (3-5 steps, >=5 repeats across >=2 sessions)
shadibrain suggest --mine

# Write mined skill candidates atomically to <logsDir>/skill-suggestions.md
shadibrain suggest --mine --write --logs ~/.claude/shadibrain/logs
```

### Flags Reference

| Flag | Default | Purpose |
| :--- | :--- | :--- |
| `--cwd <dir>` | `process.cwd()` | Repository directory to inspect via `git status --porcelain=v1 -b`. |
| `--logs <dir>` | `<shadibrainHome>/logs` | Directory containing `actions.jsonl` and rotated `actions.jsonl.1`. |
| `--limit <N>` | `5` | Maximum number of ranked suggestions returned. |
| `--no-budget` | `false` | Skip `shadibrain budget` audit during suggestion ranking. |
| `--mine` | `false` | Run offline n-gram skill-sequence miner only. |
| `--write` | `false` | Atomically write mined sequences to `skill-suggestions.md`. |
| `--json` | `false` | Emit machine-readable JSON output for scripts and CI. |

### Deterministic Priority Order

`shadibrain suggest` sorts recommendations strictly by `(score desc, id asc)` so identical repo and log states always produce identical rankings:

| Score | ID | Trigger | Recommended Command |
| :---: | :--- | :--- | :--- |
| `100` | `resolve-conflicts` | Unmerged paths (`UU`, `AA`, `DD`) | `git status --short` |
| `90` | `detached-head` | Detached `HEAD` state | `git switch -c work/detached-recovery` |
| `85` | `fix-budget` | Injection budget status is `fail` | `shadibrain budget` |
| `80` | `run-tests-dirty` | Staged or unstaged edits in a repo with a detected test runner | `npm test` / `node --test` / `pytest` |
| `72` | `review-diff` | Unstaged modifications present | `git diff --stat` |
| `68` | `commit-staged` | Staged edits present with zero unstaged changes or conflicts | `git diff --cached --stat` |
| `65` | `trim-budget` | Injection budget status is `warn` | `shadibrain budget` |
| `60` | `triage-untracked` | Untracked files present | `git status --short --untracked-files=all` |
| `58` | `push-ahead` | Local commits ahead of upstream | `git push origin <branch>` |
| `55` | `pull-behind` | Local branch behind upstream | `git pull --ff-only` |
| `52` | `promote-skill` | Offline miner found repeated 3-5 step workflow across 2+ sessions | `shadibrain suggest --mine --write` |
| `45` | `init-git` | Current directory is not inside a git worktree | `git init` |
| `40` | `check-ledger` | Working tree is clean | `shadibrain ledger list` |
| `30` | `run-doctor` | Always included baseline diagnostic | `shadibrain doctor` |

### Offline Skill-Sequence Mining Rules

- Reads both `actions.jsonl.1` (rotated) and `actions.jsonl`, silently skipping torn or non-JSON lines.
- Extracts 3- to 5-step n-grams per session (`tool:head` when a command head exists, otherwise `tool`).
- Discards monotonous runs (such as `Read > Read > Read`).
- Keeps sequences occurring at least **5 times** across at least **2 distinct sessions**.
- Applies longest-form subsumption: shorter sub-sequences contained inside a kept longer sequence with equal or higher count are dropped.

---

## 2. Plugin Manual-Only Enforcer (`shadibrain pm-manual`)

Large Claude Code plugin packs inject dozens of skill descriptions into every turn by default. Setting `disable-model-invocation: true` in each cached `SKILL.md` and `commands/*.md` removes those descriptions from always-loaded context while keeping `/plugin:name` slash commands fully usable.

### Quick Usage

```bash
# Audit cached pm-skills files without modifying anything (exits 1 if any lack the flag)
shadibrain pm-manual --check

# Apply disable-model-invocation: true atomically across cached pm-skills
shadibrain pm-manual

# Target a specific cached plugin pack or every cached plugin pack
shadibrain pm-manual --plugin my-plugin-pack
shadibrain pm-manual --all-plugins --check --json

# Reversible transition: remove disable-model-invocation from frontmatter
shadibrain pm-manual --auto --plugin my-plugin-pack

# Target a custom plugins directory (e.g., isolated CI fixture)
shadibrain pm-manual --check --json /path/to/claude/plugins
```

### Flags and Exit Codes

| Flag | Default | Purpose |
| :--- | :--- | :--- |
| `--check` | `false` | Read-only audit; writes nothing, exits `1` if any files need changes. |
| `--auto` | `false` | Reversible mode: removes `disable-model-invocation` from frontmatter. |
| `--plugin <name>` | `pm-skills` | Cached plugin namespace under `<pluginsDir>/cache/<name>`. |
| `--all-plugins` | `false` | Apply or check every plugin directory under `<pluginsDir>/cache/`. |
| `--claude-dir <dir>` | `~/.claude` | Override base Claude Code config directory. |
| `--json` | `false` | Emit structured `{ total, changed, errors, plugins, mode, check }` JSON. |

**Exit codes:**
- `0`: All target files already compliant (or updated cleanly without errors).
- `1`: `--check` detected one or more non-compliant files.
- `2`: One or more filesystem read/write errors occurred (reported in `errors[]` without crashing).

### Safety and Formatting Guarantees

- **Cache-only scope**: Only modifies files under `<pluginsDir>/cache/<plugin>/`. Marketplace git checkouts under `<pluginsDir>/marketplaces/` and non-skill markdown files (such as `README.md`) are never touched.
- **Byte-preserving edits**: Preserves UTF-8 BOM, CRLF vs LF line endings, and horizontal rules (`---`) inside the markdown body.
- **Strict YAML boolean matching**: Replaces `disable-model-invocation: false`, spaced colons (`disable-model-invocation : false`), and quoted strings (`"true"`). Leaves valid unquoted booleans (`True # note`) untouched.
- **Corruption resilience**: Unclosed opening fences or missing frontmatter receive a clean prepended block without discarding any existing content. All writes use `atomicWrite` (temp file + rename) so partial writes never leave corrupted files.
- **Doctor integration**: When `<claudeDir>/plugins/cache/pm-skills` is present, `shadibrain doctor` automatically audits compliance and warns if a plugin update overwrote the cache.
