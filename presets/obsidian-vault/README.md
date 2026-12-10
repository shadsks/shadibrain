# Preset: Obsidian / Markdown Vault (`obsidian-vault`)

> Opt-in preset (`presets.obsidianVault: true`). Zero hardcoded paths: configure `memory.vaultDir` in `shadibrain.config.json` or set `SHADIBRAIN_VAULT=/path/to/your/vault`.

## How It Works

1. Indexes your Markdown notes, ADRs, and decision logs locally into a SQLite FTS5 + 128-dim hashed subword vector database (`runtime/memory.sqlite`).
2. Queries fuse BM25 keyword rank with cosine similarity via Reciprocal Rank Fusion (RRF) weighted by temporal recency decay.
3. Runs 100% locally at 0 LLM tokens and <25ms latency.

## Quick Setup

```bash
shadibrain init --profile standard --preset obsidian-vault --vault "/path/to/Obsidian Vault"
shadibrain boost memory index
shadibrain boost memory query "authentication migration decision"
```
