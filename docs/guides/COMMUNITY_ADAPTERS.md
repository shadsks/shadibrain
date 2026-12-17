# Community Host Adapters

shadibrain's primary, turnkey installer (`shadibrain init`) targets **Claude Code** (`~/.claude/settings.json`). Because every guard is a pure stdin/stdout JSON script and the 15 agent-facing zero-token boosters sit behind a standard **JSON-RPC 2.0 stdio MCP server**, wiring shadibrain into other AI coding hosts takes less than 2 minutes.

---

## 1. Any MCP-Compatible Host (Cursor, Windsurf, Cline, Zed, Antigravity, Codex, OpenCode)

Register `boosters/sb_mcp_server.py` as a local stdio MCP server to gain the 15 agent-facing zero-token engines (16 command names: `index`/`query`, `blast`, `pack`, `contracts`, `memory`, `loop`, `cache-audit`, `skills`, `autofix`, `codemod`, `precommit`, `sandbox`, `evict`, `bandit`, `brief`) at 238 tokens total schema cost:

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

*(On macOS/Linux, use `"python3"` if `python` is not symlinked.)*

---

## 2. Google Antigravity (`hooks.json` + `mcp_config.json`)

Shortcut: point an Antigravity, Cursor, or Claude Code hook at the universal dispatcher. It reads the host's own payload on stdin, runs the shared guard stage under its timeout and fail-open/fail-closed policy, and answers in the host's own schema:

```bash
python boosters/sb_boost.py hooks antigravity pre-tool   # hosts: claude, antigravity (agy), cursor, generic
```

The manual translator below still works if you want full control.

Antigravity's native lifecycle hooks pass tool arguments under `toolCall.args`. You can wire `shadibrain-boosters` directly in `mcp_config.json` and call `src/guards/bash-guard.js` via a 5-line JSON adapter translating `toolCall.args.CommandLine` -> `tool_input.command`:

```js
// Example Antigravity PreToolUse translator
const { classify } = require('/path/to/shadibrain/src/guards/bash-guard');
const verdict = classify(payload.toolCall?.args?.CommandLine || '', {
  powershell: process.platform === 'win32',
});
if (verdict && verdict.decision === 'deny') {
  console.error(`shadibrain bash-guard: ${verdict.reason}`);
  process.exit(2);
}
```

---

## 3. Cursor / Windsurf Rules + Terminal Integration

1. Add `shadibrain-boosters` to `.cursor/mcp.json` (same JSON block as Section 1).
2. Add a concise 4-line instruction to `.cursor/rules/shadibrain.mdc`:
   ```markdown
   Before broad codebase searches or multi-file refactors, call MCP `shadibrain_run`:
   - `{"cmd": "query", "args": ["<symbol>"]}` for instant symbol lookup
   - `{"cmd": "blast", "args": ["<file>", "--cwd", "."]}` for caller & test impact
   - `{"cmd": "contracts", "args": ["diff", "--cwd", "."]}` for API drift checks
   ```

---

## 4. CI / Git Pre-Commit Integration (Host-Agnostic)

Run shadibrain's deterministic checks in GitHub Actions or local pre-commit hooks without any AI host at all:

```bash
# Check API/schema contract drift against baseline
node /path/to/shadibrain/bin/shadibrain.js boost contracts diff --cwd .

# Audit Claude Code context budget in CI
node /path/to/shadibrain/bin/shadibrain.js budget --json
```

Want official first-class `shadibrain init --host <name>` support for another host? See [CONTRIBUTING.md](../../CONTRIBUTING.md) to open a thin adapter PR.
