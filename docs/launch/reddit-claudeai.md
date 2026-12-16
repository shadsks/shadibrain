# r/ClaudeAI Draft

## Title

shadibrain: open-source local hooks to block secrets and destructive shell commands in Claude Code (0 dependencies)

## Body

I built **shadibrain**, an MIT-licensed set of local Claude Code hooks and zero-token CLI/MCP tools using only Node.js 18+ and Python 3.11+ standard library (zero npm packages, zero pip packages).

Repo: https://github.com/shadsks/shadibrain
Docs and benchmarks: https://shadsks.github.io/shadibrain/

### Main problem it solves

1. **Destructive shell commands:** Simple glob or prefix deny patterns can miss commands wrapped in `sh -c`, `sudo`, `env -iS`, `docker exec`, `git --no-pager push -f`, or `$'\x2f'` escapes. shadibrain runs a local POSIX/PowerShell lexer in `PreToolUse` that blocks recursive root/home/wildcard deletes and force-pushes, and prompts for confirmation on 26 destructive command families (`git reset --hard`, `terraform destroy`, `kubectl delete`, SQL `DROP`/`DELETE` without `WHERE`). Tested against 104 vectors (88 threat + 16 benign false-positive traps): 104/104 exact, 0 false positives, 0.013 ms p95.
2. **Hardcoded secrets:** A 15-pattern linear-time DLP scanner blocks `PreToolUse` `Write`, `Edit`, and `MultiEdit` calls containing AWS keys, GitHub PATs, private keys, JWTs, Stripe/Slack tokens, Bearer tokens, or URL credentials (13/13 secret families caught, 0/10 false positives on `process.env`, `[REDACTED]`, and shell variables). Known limits: Bash commands (such as `echo KEY > .env`) are not secret-scanned, and staged git commit scanning requires opting in via `shadibrain precommit install`.

### Supporting features

- **Context budget & prompt-cache checks:** `shadibrain budget` measures unconditional `CLAUDE.md`, rules, and hook characters; `shadibrain doctor` runs `SessionStart` hooks twice to confirm byte-identical stdout so prompt caching is not silently invalidated.
- **Retry-loop breaker:** Warns after 3 identical tool failures and blocks at 4.
- **15 local Python tools behind 2 MCP tools (230 tokens total schema):** Symbol search (SQLite FTS5), AST + git co-change blast radius, API contract diff, hybrid BM25 + vector doc search (100% Recall@3 on 5/5 probes over the frozen guide fixture), autofix, AST codemod, staged precommit scanner, isolated git-worktree preflight/bisect, cross-host hook dispatcher, and session context evictor.

### Measured benchmarks and cost estimates

- **Measured 10-task live Claude Code A/B** (`bench/results/e2e-traces.json`, `claude-sonnet-5-5`): Both arms passed 10/10 synthetic coding tasks (~5 turns each); measured API cost moved from `$0.6314` to `$0.5039` (-20.2%, about `$0.013` per task). **Confound:** the control arm had an ~8,000-char repeated `CLAUDE.md` (including "carefully inspect every file in the repository") while the shadibrain arm had a 2-line `CLAUDE.md`, so the -20.2% mostly reflects `CLAUDE.md` size, not hooks or MCP alone.
- **Footprint and MCP schema:** shadibrain's standard profile footprint is 652 estimated tokens (432 minimal), compared against an example 8,347-token config fixture. Installing shadibrain does not edit your `CLAUDE.md`; `shadibrain budget` audits always-loaded context so you can trim it yourself. The 2-tool MCP server adds 230 schema tokens per request.
- **Heavy-session cost estimate** (`node bench/cost-estimate.js`, estimate only, not a measured bill): For a 100-request heavy session (1 full-repo discovery pass `104,563 -> 223` tokens, 20,000 history tokens compacted once, unchanged output tokens, Claude list prices retrieved 2026-12-16):
  - **Shadibrain by itself (`CLAUDE.md` unchanged, `+230` MCP schema tokens/request counted as a cost):** **$0.24** on `claude-sonnet-5-5` with prompt caching (**$0.20** uncached), **$0.48** on `claude-opus-5-5` (**$0.40** uncached).
  - **Conditional (if you also trim `CLAUDE.md` as `shadibrain budget` suggests, example `8,347 -> 652` tokens; MCP schema counted once inside `652`):** **$0.34** on `claude-sonnet-5-5` with prompt caching (**$1.78** uncached), **$0.68** on `claude-opus-5-5` (**$3.57** uncached).
  Full method: `docs/guides/BENCHMARKS.md#dollar-estimate-per-session`.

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

Opt-in workflow presets (`design-unslop`, `concise-ste`, `obsidian-vault`) are off by default. It also includes a `.claude-plugin/plugin.json` manifest validated with `claude plugin validate --strict .` (use either the plugin install or `npx shadibrain init`, not both, or hooks register twice).

Known limitations are in `SECURITY.md`: the bash firewall is a static shell lexer (not a kernel sandbox), Bash commands are not secret-scanned (the write guard covers `Write`, `Edit`, and `MultiEdit` only), and staged commit scanning is opt-in via `shadibrain precommit install`. Feedback and edge-case command vectors are welcome.
