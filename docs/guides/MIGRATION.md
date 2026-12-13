# Migration Guide: Legacy `~/.claude` Setups to ShadiBrain

This guide covers moving an existing Claude Code environment (monolithic `CLAUDE.md`, `claude-mem` SQLite stores, `mem0` memory records, or hand-wired `settings.json` hooks) onto **ShadiBrain** safely, with zero data loss and full rollback.

---

## 1. Pre-Flight Audit (Read-Only)

Run `shadibrain doctor` and `shadibrain budget` before changing any files:

```bash
# Audit current hooks, skill description caps (<=1,536 chars), route matrix, and legacy leftovers
npx shadibrain doctor

# Measure unconditional SessionStart character and token injection
npx shadibrain budget
```

`shadibrain doctor` checks for three common legacy memory leftovers:
- `plugins/cache/thedotmack` (legacy `claude-mem` plugin cache)
- `~/.claude-mem` (SQLite database + vector cache)
- `mem0` binary still present on `PATH`

It also validates that every user-level `SKILL.md` (`description` + `when_to_use`) stays under Claude Code's `1,536`-character listing truncation cap.

---

## 2. Dry-Run Memory Migration (`claude-mem` + `mem0` -> Markdown Vault)

`shadibrain migrate` invokes `tools/migrate/brain_swap_import.py` in isolated Python mode (`python -I`). It opens `~/.claude-mem/claude-mem.db` **strictly read-only** (`mode=ro`) via SQLite's online backup API.

Always preview first with `--dry-run` and `--manifest-out`:

```bash
# Preview exact file creations, unified diff samples, redaction counts, and manifest without writing
npx shadibrain migrate \
  --vault /path/to/your/vault \
  --db-dir ~/.claude-mem \
  --mem0-json /path/to/mem0-records.json \
  --manifest-out ./backup-manifest.json \
  --dry-run
```

If you have the `mem0` CLI installed and want live read-only export instead of `--mem0-json`, omit `--mem0-json` and pass `--user-id <your-id>` (or set `MEM0_USER_ID`).

---

## 3. Execute Final Archived Migration

When the dry-run plan looks right, run with `--final` to produce a read-only offline ZIP archive, SHA-256 checksum, SQLite `PRAGMA quick_check` restore test, and redacted Markdown vault notes:

```bash
npx shadibrain migrate \
  --vault /path/to/your/vault \
  --db-dir ~/.claude-mem \
  --mem0-json /path/to/mem0-records.json \
  --manifest-out ~/.claude/shadibrain/backups/brain-swap/backup-manifest.json \
  --final
```

### What Gets Written

| Artifact | Location | Redacted? | Notes |
| :--- | :--- | :---: | :--- |
| **Raw offline archive** | `~/.claude/shadibrain/backups/brain-swap/raw-archive-final.zip` | No (keep offline) | Read-only ZIP with SQLite backup, `mem0-records.json`, `manifest.json`, and non-chroma files. |
| **Archive README** | `raw-archive-final.zip.README.txt` | Summary only | SHA-256 digest, row counts, cutoff max IDs, restore instructions. |
| **Backup manifest** | `--manifest-out` JSON | Counts only | Structured schema v1 manifest with write stats and redaction counts. |
| **Vault notes** | `<vault>/References/claude-mem/` & `<vault>/References/mem0/` | **Yes** | All 13 secret families, generic assignments, and personal emails replaced with `[REDACTED]`; code identifiers and allowlisted domains preserved. |

Re-running the importer is **idempotent**: unchanged notes are skipped byte-for-byte, and renamed records automatically clean up stale older files.

---

## 4. Wire ShadiBrain Into `~/.claude/settings.json`

1. Preview exact hook & MCP edits without touching disk:

```bash
npx shadibrain init --profile standard --vault /path/to/your/vault --dry-run --yes
```

2. Apply with automatic timestamped `settings.json` backup:

```bash
npx shadibrain init --profile standard --vault /path/to/your/vault --yes
```

3. If you only want the Bash/PowerShell Firewall registered in an existing custom `settings.json` without running the full wizard, use the standalone atomic registrar:

```bash
node src/guards/bash-guard-register.js ~/.claude/settings.json
# Undo cleanly anytime:
node src/guards/bash-guard-register.js ~/.claude/settings.json --undo
```

---

## 5. Retire Legacy Stores & Verify

1. Close active Claude Code CLI and IDE sessions so legacy workers release file handles.
2. Confirm the archive matches live state before deletion:

```bash
npx shadibrain migrate --verify-live --db-dir ~/.claude-mem --archive ~/.claude/shadibrain/backups/brain-swap/raw-archive-final.zip
```

3. Remove legacy `~/.claude-mem`, `plugins/cache/thedotmack`, and uninstall `mem0` if no longer needed.
4. Re-index your migrated vault into ShadiBrain's zero-token hybrid BM25 + vector RRF engine:

```bash
npx shadibrain boost memory index
npx shadibrain doctor
```

---

## Rollback

- **ShadiBrain hooks & MCP**: `npx shadibrain init --uninstall` cleanly removes only ShadiBrain entries while preserving your other hooks.
- **Standalone Bash Guard**: `node src/guards/bash-guard-register.js ~/.claude/settings.json --undo` restores your settings (and writes `<file>.bak-bashguard` before changing anything).
- **Legacy `claude-mem` database**: Unzip `raw-archive-final.zip` and copy `claude-mem.db` plus `claude-mem-files/*` back into `~/.claude-mem/`.
