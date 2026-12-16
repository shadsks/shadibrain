# Show HN Draft

## Title

Show HN: shadibrain - local hooks that block secrets and destructive shell commands in Claude Code

## Body

I built shadibrain (https://github.com/shadsks/shadibrain) to enforce shell safety and secret blocking in local code instead of prose rules in CLAUDE.md.

Why: Claude Code's built-in glob deny rules can be bypassed by wrappers (`sudo`, `env -iS`, `sh -c`, `docker exec`), global git flags (`git --no-pager push -f`), or shell escapes (`$'\x2f'`). Prose rules in CLAUDE.md also add thousands of input tokens on every turn and degrade over long sessions.

What shadibrain blocks locally (Node.js 18+ and Python 3.11+ standard library only, zero runtime dependencies):

- Destructive shell commands (`PreToolUse`): a POSIX/PowerShell lexer unwraps nested shells and wrappers up to depth 8. It blocks recursive root/home/wildcard deletes and force-pushes, and prompts for confirmation on 26 destructive command families (`git reset --hard`, `terraform destroy`, `kubectl delete`, SQL `DROP`/`DELETE` without `WHERE`, etc.). On a 104-vector test suite (88 threat vectors + 16 benign traps like `--force-with-lease` and commit messages), it scores 104/104 with 0 false positives at 0.015 ms p95.
- Hardcoded secrets (`PreToolUse` write guard + staged `git precommit` scan): a 15-pattern linear regex scanner catches 13/13 secret families (private keys, AWS keys, GitHub PATs, JWTs, Stripe, Slack, Bearer tokens, URL credentials) with 0/10 false positives on benign traps (`process.env`, `[REDACTED]`, shell vars).

Supporting features:

- Context budget audit (`shadibrain budget`) and SessionStart byte-stability check (`shadibrain doctor`) so hooks do not silently bust prompt caching.
- Retry-loop circuit breaker (warns at 3 identical failures, blocks at 4).
- 15 local Python stdlib tools exposed through a 2-tool stdio MCP server (230 schema tokens total): SQLite FTS5 symbol search, AST + git co-change blast radius, contract diffing, hybrid BM25 + vector doc search (100% Recall@3 on 5/5 probes over the frozen guide fixture), autofix, AST codemod, isolated git-worktree preflight/bisect, cross-host hook dispatcher, and context evictor.

Numbers and cost estimates:

- Offline benchmark (`npx shadibrain bench`): cuts always-loaded context from 8,347 to 652 estimated tokens (-92.2% standard profile) and MCP tool schema overhead from 11,200 (48-tool reference stack) to 230 tokens (-97.9%).
- Cost estimate (`node bench/cost-estimate.js`): using Claude list prices retrieved 2026-12-16 and assuming 100 model requests per session, 1 full-repo discovery pass, 20,000 history tokens compacted once, and unchanged output tokens, estimated savings are $0.48 per session on claude-sonnet-5-5 with prompt caching ($3.98 uncached) and $0.95 on claude-opus-5-5 ($7.96 uncached). These are estimates, not measured bills.
- Measured live A/B (`bench/results/e2e-traces.json`): across 10 hermetic coding issues run through `claude -p` on claude-sonnet-5-5, both arms passed 10/10 and total API cost dropped from $0.6314 to $0.5039 (-20.2%, 10/10 cost wins, p = 0.00195).

Install and rollback:

    npx shadibrain init --profile standard --dry-run --yes
    npx shadibrain init
    npx shadibrain init --uninstall

Every install writes a timestamped backup of `~/.claude/settings.json`. MIT licensed. Known limits (it is a static lexer, not a kernel sandbox, so dynamic variable indirection like `d=/; rm -rf $d` is out of scope) are documented in SECURITY.md.

Happy to answer questions about the shell lexer, hook protocol edge cases, or the benchmark methodology.
