# Antigravity IDE & CLI Adapter (`adapters/antigravity/`)

Wire shadibrain's deterministic safety hooks, AEP capability lattice, and 25 zero-token boosters into Google Antigravity in one command:

```bash
shadibrain init --host antigravity --profile standard --yes
```

## Included Lifecycle Hooks
- `hooks/session_start.mjs`: Byte-stable SessionStart context banner.
- `hooks/shadibrain_inject.mjs`: Bounded session context injector.
- `hooks/shadibrain_pretool.mjs`: Runs `bash-guard.js` + 15-pattern DLP secret blocker on `toolCall.args`.
- `hooks/shadibrain_posttool.mjs`: PostToolUse normalized telemetry hook.
- `hooks/shadibrain_stop.mjs`: Clean session stop hook.
- `mcp_config.template.json`: Zero-path-leakage MCP server template (`${SHADIBRAIN_ROOT}/boosters/sb_mcp_server.py`).
