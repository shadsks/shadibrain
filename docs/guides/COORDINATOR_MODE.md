# Coordinator Mode & Worker Handoff Protocol

shadibrain's optional Coordinator Mode (`src/coordinator/`) separates planning/orchestration from code-editing workers:

- **`coord-state.js`**: Tracks active coordinator state (`coordinator-state.json`).
- **`coordinator-guard.js`**: Blocks direct source edits in coordinator mode while permitting docs/plans.
- **`handoff-validator.js`**: Enforces compact worker handoffs (`<8,000` chars, `Verified:`, `Next:`, optional `file:line` citations).
- **`relay.js`**: Records DLP-redacted handoff summaries to a local JSONL journal.

```bash
shadibrain coordinator status
shadibrain coordinator reset
shadibrain coordinator handoff-check report.md
```
