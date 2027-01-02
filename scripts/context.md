# Local Deterministic Context Retrieval CLI (`context.js`)

By default, a pull-only, read-only local context retriever using installed Node built-ins only (`node:fs`, `node:path`, `node:os`, `node:crypto`, `node:sqlite`). Zero external dependencies, zero network access, zero automatic prompt injection, and zero writes by default. Explicit snapshot capture writes a local evidence file. See the snapshot section below.

## Module Layout

- `context.js`: CLI entrypoint, flag parsing, constraint loading, and public exports (`parseArgs`, `runCheckSchemas`, `runRetrieve`, `redactText`, `matchesProjectPath`).
- `context-lib/scope.js`: DLP redaction, canonical root containment, traversal/symlink rejection, and strict tag/key/ledger project scoping.
- `context-lib/sources.js`: Read-only SQLite and opt-in scoped vault readers plus `check-schemas`.
- `context-lib/assemble.js`: Deterministic ranking, deduplication, content-budget selection, bounded metadata, structured recovery data, and text formatting.
- `context-lib/test-fixtures.js` + `context.test.js`: Isolated fixture and adversarial regression suite.

## Supported Sources (Read-Only)

| Source | Default File | Tables Queried | Project Isolation Rule |
| :--- | :--- | :--- | :--- |
| `memory` | `<runtime>/memory.sqlite` | `docs`, `docs_fts` | Canonical containment under `--project-root` when passed (no fallback to same-name folders elsewhere); otherwise exact path segment `/<project>/` or `/<project>.md`. Rejects `..` traversal and symlink escapes. |
| `episodic` | `<runtime>/episodic.sqlite` | `episodes` | Every path in `files` must pass project/root containment. Empty, malformed, unscoped, traversal, or mixed-project episodes are rejected. |
| `symbols` | `<runtime>/symbols.sqlite` | `symbols` (FTS5), `file_meta` | Exact case-insensitive `repo = <project>` match and traversal-free relative `relpath` (contained under `--project-root` when on disk). |
| `unified` | `<runtime>/shadibrain.db` | `memory`, `ledger`, `symbols` | `memory`: tag/key `<project>` or `project:<project>`, rejects conflicting `project:<other>` tags and out-of-root path keys; `ledger`: explicit `<project>` prefix on `id`/`route`/`title`, rejects conflicting project prefixes and prose-only mentions; `symbols`: canonical `--project-root` containment or exact segment match. |
| `vault` (opt-in) | `--vault-dir` or `SHADIBRAIN_VAULT` | Scoped `.md` notes | OFF by default. Enabled only with `--include-vault` or `--sources ...,vault`. Scoped to `Notes/Superbrain/Ledger/<project>.md`, `References/sessions/<project>`, `References/claude-mem/<project>`, or validated `--vault-scope`. |

Missing, unreadable, corrupt, or schema-mismatched databases are skipped cleanly and recorded in `diagnostics[]`. No schema migration is performed or required.

## Usage

```bash
# 1. Inspect local SQLite schemas read-only (reports tables, counts, missing DBs)
node context.js check-schemas

# 2. Retrieve budgeted, deduplicated, redacted project context (JSON default)
node context.js retrieve \
  --project shadibrain \
  --project-root C:/Users/User/shadibrain \
  --query "redact secret" \
  --budget-chars 4000 \
  --max-items 25 \
  --constraint "Never touch engines"

# 3. Opt-in scoped Obsidian vault notes
node context.js retrieve \
  --project shadibrain \
  --query "budget" \
  --include-vault \
  --vault-dir "C:/Users/User/Documents/Obsidian Vault"

# 4. Changed-only retrieval using prior output hashes
node context.js retrieve --project shadibrain --query "redact" > prev.json
node context.js retrieve --project shadibrain --query "redact" --changed-only --hashes prev.json

# 5. Expand an omitted item via structured argv (no shell interpolation)
# Pass [...result.recovery.base_args, ...pointer.expand_args] to execFile/spawnSync
node context.js retrieve --project shadibrain --runtime-dir <dir> --expand "legacy-symbols:shadibrain/src/core/lib.js:162:redact"

# 6. Human/agent text format
node context.js retrieve --project shadibrain --query "redact" --format text
```

## CLI Flags

- `retrieve` (default) | `check-schemas` (`--check-schemas`): Operation mode.
- `--project <name>`: Required project scope for `retrieve` (`[A-Za-z0-9._-]{1,128}`), or derived from `--project-root`.
- `--project-root <dir>`: Explicit canonical project root. When supplied, all path-based records must resolve strictly inside this root (no fallback to same-name folders elsewhere; rejects `..` traversal, relative paths, and symlink escapes). Tag-only records (`unified-memory`, `unified-ledger`, `legacy-symbols`) stay strictly scoped by project tag/prefix/repo.
- `--query, -q <text>`: Optional search text. Tokenized and passed through bound SQL parameters and escaped FTS5 phrases.
- `--sources <csv>`: Comma-separated subset of `memory,episodic,symbols,unified,vault`. Default: `memory,episodic,symbols,unified`.
- `--include-vault`: Explicit opt-in for scoped vault notes.
- `--vault-dir <dir>`: Vault root directory (used only when vault is enabled).
- `--vault-scope <relpath>`: Repeatable relative path inside `--vault-dir`. Rejects absolute paths, drive prefixes, `..` traversal, and symlinks.
- `--runtime-dir <dir>`: Override runtime directory containing SQLite DBs. When set, global `~/.claude` fallback is disabled.
- `--memory-db`, `--episodic-db`, `--symbols-db`, `--unified-db <path>`: Per-database path overrides.
- `--budget-chars <N>`: Strict character budget for **included item content only** (default `4000`). See Content vs Envelope Budget below.
- `--max-items <N>`: Strict maximum number of included items (default `25`).
- `--constraint <text>` / `--constraints-file <path>`: Preserved constraints returned verbatim (after secret redaction) outside the item content budget.
- `--hashes <file>` / `--hashes-json <json>`: Prior content hashes (JSON array, `{ id: sha256 }` map, or prior `context.js` JSON output).
- `--changed-only`: Omit items whose `content_hash` matches supplied hashes (recorded under `omissions.counts.unchanged`).
- `--expand <id>`: Repeatable recovery pointer ID to fetch directly while preserving project/root isolation, source selection, constraints, and redaction.
- `--format <json|text>`: Output format (default `json`).

## Content vs Envelope Budget & Metadata Bounds

- **`budget.applies_to = "included_item_content"`**: `--budget-chars` strictly caps `budget.used_chars` (the sum of `item.chars` across included `items[]`).
- **Envelope overhead**: Full JSON/text output is larger than `--budget-chars` because it also includes preserved `constraints` (never evicted), per-item refs/hashes, `omissions`, `recovery`, `security`, and `diagnostics`.
- **Bounded redundant metadata** (reported in `budget.metadata_limits`):
  - `duplicate_refs`: capped at `10` per included item (overflow counted in `duplicate_refs_truncated`).
  - `omissions.items`: capped at `50` entries (exact totals always preserved in `omissions.total` and `omissions.counts`; overflow in `omissions.truncated`).
  - `recovery.expand_pointers`: capped at `50` entries (overflow in `recovery.expand_pointers_truncated`).
  - `recovery.item_hashes`: records only delivered (`items[]`) hashes so omitted items are never suppressed by a later `--changed-only` run.
  - Shared recovery scope (`project`, `project_root`, `runtime_dir`, `db_overrides`, `sources`, `include_vault`, `vault_dir`, `vault_scopes`, `constraints`) is emitted once in `recovery.scope` and `recovery.base_args` rather than repeated on every pointer.

## Structured Recovery (No Shell Interpolation)

Omitted items (`budget` or `max_items`) emit structured recovery data instead of shell-interpolated command strings:

- `recovery.scope`: machine-readable copy of the original root, DB, vault, source selection, and redacted constraints.
- `recovery.base_args`: exact argv array preserving original `--project`, `--project-root`, `--runtime-dir`, per-DB overrides, `--sources`, `--include-vault`/`--vault-dir`/`--vault-scope`, and `--constraint` flags.
- `recovery.expand_pointers[i].expand_args`: per-item argv suffix (`["--expand", id]` plus `["--budget-chars", String(chars)]` when an item exceeds the default 4000-char budget).
- Execute directly without a shell: `spawnSync(process.execPath, [contextCliPath, ...result.recovery.base_args, ...pointer.expand_args])`.

## Guarantees & Security Controls

1. **Read-Only Access**: Every SQLite database is opened with `new DatabaseSync(path, { readOnly: true })` only after `fs.existsSync(path)`. Missing DBs are never created.
2. **Bound Queries**: All SQL filters use `?` bound parameters, `ESCAPE '!'` for `LIKE`, and double-quoted phrase tokens for FTS5.
3. **Strict Isolation**: Explicit `--project-root` enforces canonical containment (including symlink resolution; case-sensitive on POSIX paths, case-folding on Windows/UNC paths) with zero fallback to same-name folders elsewhere; mixed-project episodes and conflicting project keys, tags, routes, titles, and stacked prefixes are rejected.
4. **No Secret Leakage**: 15 DLP patterns redact all output fields, source metadata, paths, CLI errors, and constraints. Sensitive memory keys and secret-bearing IDs/locators use deterministic `opaque:<sha256>` recovery handles across included, duplicate, unchanged, and omitted metadata, and sensitive vault filenames (`.env*`, `*.pem`, `*.key`, `*secret*`, `*credential*`) are skipped before reading.
5. **Exact Deduplication & Determinism**: Canonicalized content is hashed with SHA-256. Repeated runs over unchanged inputs produce byte-for-byte identical output.

## Exit Codes

- `0`: Completed (including when one or more optional sources were skipped; inspect `diagnostics[]`).
- `2`: Invalid arguments, unsafe `--project`/`--project-root`/`--vault-scope`, or unreadable `--hashes`/`--constraints-file`.

## Integration Command

Run on demand from any wrapper, task runner, or agent tool call (never auto-injected into prompts):

```bash
node C:/Users/User/.claude/superbrain/bin/context.js retrieve --project <project> --project-root <root> --query "<query>" --budget-chars 4000 --format json
```

Portable repository copy:

```bash
node C:/Users/User/shadibrain/scripts/context.js retrieve --project <project> --project-root <root> --query "<query>" --budget-chars 4000 --format json
```

## Fixture Tests

```bash
node --test C:/Users/User/.claude/superbrain/bin/context.test.js
node --test C:/Users/User/shadibrain/scripts/context.test.js
```

## Opt-in local snapshots

Use an existing private local directory outside source and vault indexes. Restrict its ACL to the current user.
Use a filesystem supporting hard links. The store is trusted local input. Checksums detect corruption, not authorship.
The same redactor applies to notes and evidence. Review sensitive free text before capture. Files are plaintext.
Use UTF-8 JSON on stdin only when passing --notes-stdin. Example in PowerShell from the staged folder, with
$root, $runtime and $private set to existing absolute directories for the project, local runtime and store.

~~~powershell
$scope = @('--project','alpha','--project-root',$root,'--store',$private,'--provider','local','--task','T71','--session','s1')
$pull = @('--runtime-dir',$runtime,'--query','cache','--snapshot')
$notes = '{"requirements":["retain refs"],"decisions":["keep cache"],"rejected":["rewrite"],"failures":["timeout"],"tests":["retry passed"],"refs":["cache.js:8"],"unfinished":["review"],"preferences":[{"scope":"task","target":"T71","key":"tone","value":"brief","provenance":"user request","timestamp":"2026-12-30T00:00:00.000Z","confidence":1}]}'
$a = $notes | node ./context.js retrieve @scope @pull --notes-stdin | ConvertFrom-Json
$b = node ./context.js retrieve @scope @pull --prior $a.id --changed-only | ConvertFrom-Json
node ./context.js retrieve @scope --recover $a.id
node ./context.js retrieve @scope --recover $b.id
~~~

Keep the id, scope flags and store path through compaction. Recovery reads the immutable file without querying sources.
Capture saves the full selected result before emitting any delta. No implicit latest pointer, background indexing or injection.
With --prior, omitted note lists carry forward. A supplied list replaces that category, including an explicit empty list.
Source evidence and retrieval constraints refresh on every pull. Repeat retrieval flags and keep lasting requirements in notes.
Check data.result.omissions, diagnostics and recovery pointers for excluded evidence. Snapshot recovery covers selected items only.

Preference targets are * for global, the exact project name for project, or the matching provider, task or session flag.
Each snapshot stays bound to its project, physical root and complete scope tuple, even for global preferences.
To reuse a global preference elsewhere, explicitly supply that record again. No automatic cross-scope transfer or application.
Supply a UTC ISO timestamp with milliseconds and confidence from 0 to 1. A newer record replaces the same scope, target
and key. Set invalidated to true on a newer record to retire it. Ignore retired records when applying preferences.
Old snapshots remain historical. No automatic expiry or deletion.

Full responses contain mode, id and data. The id hashes compact UTF-8 JSON.stringify(data) with SHA-256.
For delta, verify prior against the base. Overlay patch on data, merging patch.result one level into the old result.
Index base items then changed items by id. Replace items with the entries in order. Verify the reconstructed id.
Removed ids left the selection, which may reflect deletion, budget, diagnostics or query changes.
If the delta would equal or exceed full wire size, mode is full. Byte counts include the trailing newline.
On replay mismatch recover the new id directly. Missing, stale or corrupt bases fail closed with exit 2.
Add --retry-full to --snapshot --prior ID --changed-only to capture a fresh full snapshot if the base file is absent.
This matches a fresh request without --prior or --changed-only. Supply all needed notes again. Missing bases cannot carry notes forward.
An available base follows normal delta rules. Invalid IDs, unsafe files, scope mismatches and read errors still fail.
Input and stored data each have a 1 MiB limit. Overflow fails before publication. Interrupted writes may leave ignored
temporary files. Publication links a flushed private file without replacing existing evidence. No automatic cleanup.

### Integration and proof

For each destination compare its baseline with the copied originals first. Merge the additive flags and dispatch in
context.js, add context-lib/snapshot.js and snapshot.test.js, and merge this guide. Preserve destination-specific
source adapters and tests. Keep the relative layout. No startup hook, database change or dependency is required.
Run node --test context.test.js snapshot.test.js in each isolated copy before promotion. Never install fixture data or logs.
Staged Node v26.13.1 run in tests.log passed 22 original and 2 new tests. Six selected items measured 8521 bytes full,
727 unchanged, 5584 after edit and deletion versus 7825 refreshed full. Paths affect byte counts. Both deltas replayed
to the exact saved data. A one-character selection budget returned full. The original snapshot survived source deletion.
