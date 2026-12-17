# awesome-claude-code Entry & PR Draft

## List Entry

Place under Hooks / Security & Guardrails (or Tooling / MCP):

```markdown
- [shadibrain](https://github.com/shadsks/shadibrain) - Zero-dependency local hooks and MCP server for Claude Code that block hardcoded secrets and destructive shell commands (POSIX/PowerShell lexer, 15-pattern DLP scanner), audit SessionStart token budget and prompt-cache determinism, break retry loops, and provide 15 local Python stdlib code-analysis tools in a 238-token stdio MCP server.
```

## PR Title

Add shadibrain (secret and destructive-command hooks + 238-token local booster MCP server)

## PR Description

### Summary

Adds [shadibrain](https://github.com/shadsks/shadibrain) (MIT, v1.1.0), a zero-dependency local guardrail and tool stack for Claude Code.

### What it does

- **Destructive-command firewall (`PreToolUse`):** Zero-dependency POSIX/PowerShell shell lexer that unwraps `sudo`, `env`, `sh -c`, `docker exec`, `kubectl exec`, and nested shells; denies root/home/wildcard deletes and force-pushes and prompts on 26 destructive command families (104/104 exact on the test suite, 0 false positives, 0.013 ms p95).
- **Secret write and opt-in pre-commit blocker (`PreToolUse` + git hook):** 15-pattern linear-time DLP scanner covering `Write`, `Edit`, and `MultiEdit` calls plus opt-in `shadibrain precommit install` staged-diff checks (13/13 credential families caught, 0/10 false positives on benign traps; Bash commands are not secret-scanned).
- **Session budget, prompt-cache determinism, and loop breaker:** `shadibrain budget`, `shadibrain doctor` (2x SessionStart byte-equality check), and a retry-loop circuit breaker.
- **15 local Python 3.11+ stdlib tools behind a 2-tool stdio MCP server (238 schema tokens):** Symbol index/query, AST + git co-change blast radius, context pack, contract diff, hybrid BM25 + vector doc search, autofix, AST codemod, staged precommit scanner, isolated worktree preflight/bisect, cross-host hook dispatcher, and context evictor.
- **Reversible installation:** `npx shadibrain init` with `--dry-run`, automatic timestamped `settings.json` backup, `--uninstall`, and a validated `.claude-plugin/plugin.json` manifest (use either CLI init or the plugin, not both).

### Checklist

- [x] MIT licensed and actively maintained
- [x] Cross-OS CI (Ubuntu, macOS, Windows)
- [x] Zero runtime npm or pip dependencies
- [x] Documentation and reproducible offline benchmarks included
