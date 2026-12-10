# Contributing to ShadiBrain

Thank you for helping make AI coding agent harnesses faster, safer, and measurably disciplined.

## Engineering Principles

1. **Zero runtime dependencies**: Core Node.js modules (`src/`, `bin/`, `bench/`) use Node 18+ stdlib only. Boosters (`boosters/`) use Python 3.11+ stdlib only.
2. **Deterministic beats hopeful**: Prefer executable hooks and reproducible benchmarks over vague prompt prose.
3. **Fail-open hooks, fail-closed safety invariants**: Malformed stdin never crashes a user's session; explicit dangerous commands (like `rm -rf /` or `git push -f`) are deterministically blocked.
4. **No hardcoded user paths or secrets**: Every path resolves from `CLAUDE_CONFIG_DIR`, `SHADIBRAIN_HOME`, `SHADIBRAIN_VAULT`, or `shadibrain.config.json`.

## Running Tests & Benchmarks Locally

```bash
# Run Node.js test suites
npm test

# Run Python booster & MCP protocol tests
npm run test:py

# Run full 5-track benchmark suite and regenerate SVG charts
npm run bench:svg

# Verify local diagnostics
node bin/shadibrain.js doctor
```

## Adding a Community Host Adapter

ShadiBrain ships Claude Code hooks as its primary target. Community adapters for Antigravity, Cursor, Codex, OpenCode, or Windsurf are welcome under `docs/guides/COMMUNITY_ADAPTERS.md` or as PRs adding thin adapter translators that call `src/guards/` and `boosters/sb_mcp_server.py`.

## Pull Request Checklist

- All Node.js tests (`npm test`) and Python tests (`npm run test:py`) pass.
- Any new Bash Firewall rule includes both adversarial evasion tests and benign false-positive tests.
- Any new booster runs offline at 0 LLM tokens and includes unit tests in `tests/test_boosters.py`.
- Re-run `npm run bench` if your change impacts latency or token budgets.
