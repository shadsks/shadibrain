# r/ClaudeAI Draft

## Title

shadibrain: open-source local hooks to block secrets and destructive shell commands in Claude Code (0 dependencies)

## Body

I built **shadibrain**, an MIT-licensed set of local Claude Code hooks and zero-token CLI/MCP tools using only Node.js 18+ and Python 3.11+ standard library (zero npm packages, zero pip packages).

Repo: https://github.com/shadsks/shadibrain
Docs and benchmarks: https://shadsks.github.io/shadibrain/

### Main problem it solves

1. **Destructive shell commands:** Built-in glob deny patterns miss commands wrapped in `sh -c`, `sudo`, `env -iS`, `docker exec`, `git --no-pager push -f`, or `$'\x2f'` escapes. shadibrain runs a local POSIX/PowerShell lexer in `PreToolUse` that blocks recursive root/home/wildcard deletes and force-pushes, and prompts for confirmation on 26 destructive command families (`git reset --hard`, `terraform destroy`, `kubectl delete`, SQL `DROP`/`DELETE` without `WHERE`). Tested against 104 vectors (88 threat + 16 benign false-positive traps): 104/104 exact, 0 false positives, 0.015 ms p95.
2. **Hardcoded secrets:** A 15-pattern linear DLP scanner blocks `PreToolUse` writes and staged git commits containing AWS keys, GitHub PATs, private keys, JWTs, Stripe/Slack tokens, Bearer tokens, or URL credentials (13/13 secret families caught, 0/10 false positives on `process.env`, `[REDACTED]`, and shell variables).

### Supporting features

- **Context budget & prompt-cache checks:** `shadibrain budget` measures unconditional `CLAUDE.md`, rules, and hook characters; `shadibrain doctor` runs `SessionStart` hooks twice to confirm byte-identical stdout so prompt caching is not silently invalidated.
- **Retry-loop breaker:** Warns after 3 identical tool failures and blocks at 4.
- **15 local Python tools behind 2 MCP tools (230 tokens total schema):** Symbol search (SQLite FTS5), AST + git co-change blast radius, API contract diff, hybrid BM25 + vector doc search (100% Recall@3 on 5/5 probes over the frozen guide fixture), autofix, AST codemod, staged precommit scanner, isolated git-worktree preflight/bisect, cross-host hook dispatcher, and session context evictor.

### Measured benchmarks and cost estimates

- **Context and MCP schema:** Always-loaded context drops from 8,347 to 652 estimated tokens (-92.2% standard profile); MCP schema is 230 tokens vs 11,200 for a reference 48-tool stack (-97.9%).
- **Estimated dollar saving per session** (`node bench/cost-estimate.js`, estimate only): Assuming 100 model requests per session, 1 full-repo discovery pass, 20,000 history tokens compacted once, unchanged output tokens, and Claude list prices retrieved 2026-12-16, estimated savings are **$0.48 per session** on `claude-sonnet-5-5` with prompt caching (**$3.98** uncached) and **$0.95** on `claude-opus-5-5` (**$7.96** uncached). Full method: `docs/guides/BENCHMARKS.md#dollar-estimate-per-session`.
- **Measured 10-issue live Claude Code A/B** (`bench/results/e2e-traces.json`, `claude-sonnet-5-5`): Both arms passed 10/10; measured API cost dropped from `$0.6314` to `$0.5039` (-20.2%, 10/10 cost wins, `p = 0.00195`).

### Try it and remove it cleanly

```bash
# Preview changes without modifying files
npx shadibrain init --profile standard --dry-run --yes

# Install (writes a timestamped backup of ~/.claude/settings.json first)
npx shadibrain init

# Verify hooks, cache stability, and token budget
npx shadibrain doctor
npx shadibrain budget

# Remove all shadibrain hooks and MCP entries
npx shadibrain init --uninstall
```

Opt-in workflow presets (`design-unslop`, `concise-ste`, `obsidian-vault`) are off by default. It also includes a `.claude-plugin/plugin.json` manifest validated with `claude plugin validate --strict .`.

Known limitations are in `SECURITY.md`: the bash firewall is a static shell lexer, not a kernel sandbox, so pair it with OS containers when running untrusted repositories. Feedback and edge-case command vectors are welcome.
