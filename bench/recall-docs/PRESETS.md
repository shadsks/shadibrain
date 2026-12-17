# Opt-In Presets Guide (`presets/`)

A common reason developers bounce off agent frameworks is **bundled personal taste**. Universal engineering safety (blocking `rm -rf /`, stopping secret leaks, auditing token bloat) belongs in Core. Stylistic opinions (terse prose, em-dash rules, Obsidian directory layouts) belong in opt-in presets.

In shadibrain, **all presets are OFF by default** in `minimal`, `standard`, and `full`. Enable only what fits your workflow in `shadibrain.config.json` or via CLI flags.

## Available Presets

### 1. `concise-ste` (Concise STE / Caveman-Lite Prose + Optional Em-Dash Gate)
- **Config keys**: `presets.conciseSte: true`, `presets.noEmDash: true`
- **Env overrides**: `SHADIBRAIN_PRESET_CONCISE=1`, `SHADIBRAIN_NO_EM_DASH=1`
- **What it does**:
  - Injects Simplified Technical English (STE) discipline: active voice, <=20 words per sentence, zero filler, always preserving `file:line` and command outputs.
  - When `noEmDash` is enabled, blocks Unicode `U+2014` em-dash characters in code and prose writes on `PreToolUse` and flags them in `PostToolUse`.
- **Enable**:
  ```bash
  node bin/shadibrain.js init --profile standard --preset concise-ste --yes
  ```

### 2. `obsidian-vault` (Markdown / Obsidian Knowledge Vault Adapter)
- **Config key**: `presets.obsidianVault: true` + `memory.vaultDir: "/path/to/vault"`
- **Env overrides**: `SHADIBRAIN_PRESET_OBSIDIAN=1`, `SHADIBRAIN_VAULT="/path/to/vault"`
- **What it does**:
  - Connects your local Obsidian or Markdown ADR folder to `boosters/sb_hybrid_memory.py` (SQLite FTS5 BM25 + 128-dim hashed vector RRF + recency decay).
  - Zero hardcoded paths: if `vaultDir` is unset, the adapter indexes only repo `docs/` and task ledgers.
- **Enable**:
  ```bash
  node bin/shadibrain.js init --profile full --preset obsidian-vault --vault "~/Documents/MyVault" --yes
  ```

## Mixing & Customizing in `shadibrain.config.json`

```json
{
  "$schema": "https://raw.githubusercontent.com/shadsks/shadibrain/main/shadibrain.schema.json",
  "profile": "standard",
  "presets": {
    "conciseSte": false,
    "noEmDash": false,
    "obsidianVault": true
  },
  "memory": {
    "vaultDir": "/Users/you/Documents/EngineeringVault"
  }
}
```
