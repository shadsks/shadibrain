# Show HN Draft

## Title

Show HN: shadibrain - local hooks that block secrets and destructive shell commands in Claude Code

## Body

I built shadibrain (https://github.com/shadsks/shadibrain) to enforce shell safety and secret blocking in local code instead of prose rules in CLAUDE.md.

Why: simple prefix or glob command filters are brittle against shell wrappers (`sudo`, `env -iS`, `sh -c`, `docker exec`), global git flags (`git --no-pager push -f`), or shell escapes (`$'\x2f'`). Prose rules in `CLAUDE.md` are also advisory (the model can ignore them) and add input tokens on every turn, whereas hooks run as local code before a tool call executes.

What shadibrain blocks locally (Node.js 18+ and Python 3.11+ standard library only, zero runtime dependencies):

- Destructive shell commands (`PreToolUse`): a POSIX/PowerShell lexer unwraps nested shells and wrappers up to depth 8. It blocks recursive root/home/wildcard deletes and force-pushes, and prompts for confirmation on 26 destructive command families (`git reset --hard`, `terraform destroy`, `kubectl delete`, SQL `DROP`/`DELETE` without `WHERE`, etc.). On a 104-vector test suite (88 threat vectors + 16 benign traps like `--force-with-lease` and commit messages), it scores 104/104 with 0 false positives at 0.016 ms p95.
- Hardcoded secrets (`PreToolUse` `Write`/`Edit`/`MultiEdit` guard + opt-in staged `git precommit` scan): a 15-pattern linear-time regex scanner catches 13/13 secret families (private keys, AWS keys, GitHub PATs, JWTs, Stripe, Slack, Bearer tokens, URL credentials) with 0/10 false positives on benign traps (`process.env`, `[REDACTED]`, shell vars). Limits: the write guard covers `Write`, `Edit`, and `MultiEdit` tools only; Bash commands (such as `echo KEY > .env`) are not secret-scanned, and commit scanning requires opting in via `shadibrain precommit install`.

Supporting features:

- Context budget audit (`shadibrain budget`) and SessionStart byte-stability check (`shadibrain doctor`) so hooks do not silently bust prompt caching.
- Retry-loop circuit breaker (warns at 3 identical failures, blocks at 4).
- 15 local Python stdlib tools exposed through a 2-tool stdio MCP server (238 schema tokens total): SQLite FTS5 symbol search, AST + git co-change blast radius, contract diffing, hybrid BM25 + vector doc search (100% Recall@3 on 5/5 probes over the frozen guide fixture), autofix, AST codemod, isolated git-worktree preflight/bisect, cross-host hook dispatcher, and context evictor.

Numbers and cost estimates:

- Measured live A/B (`bench/results/e2e-traces.json`): across 10 synthetic coding tasks (~5 turns each) run through `claude -p` on `claude-sonnet-5-5`, both arms passed 10/10 and total API cost moved from $0.6314 to $0.5039 (-20.2%, about $0.013 per task). Important confound: the control arm used an ~8,000-char repeated `CLAUDE.md` (including "carefully inspect every file in the repository") while the shadibrain arm used a 2-line `CLAUDE.md`, so the -20.2% mostly reflects `CLAUDE.md` size, not hooks or MCP alone.
- Offline footprint (`npx shadibrain bench`): shadibrain's standard profile adds 652 estimated tokens (432 minimal), compared against an example 8,347-token config fixture. Installing shadibrain does not edit your `CLAUDE.md`; `shadibrain budget` audits always-loaded files so you can trim them yourself. The 2-tool stdio MCP server adds 238 schema tokens per request.
- Heavy-session cost estimate (`node bench/cost-estimate.js`, estimate only, not a measured bill): for a 100-request heavy session (1 full-repo discovery pass 117,005 -> 244 tokens, 20,000 history tokens compacted once by the evictor, unchanged output tokens, Claude list prices retrieved 2026-12-16):
  - Shadibrain by itself (`CLAUDE.md` unchanged, counting +238 MCP schema tokens/request as a cost): $0.27 on `claude-sonnet-5-5` with prompt caching ($0.22 uncached), $0.53 on `claude-opus-5-5` ($0.44 uncached).
  - Conditional, if you also trim `CLAUDE.md` as `shadibrain budget` suggests (example 8,347 -> 652 tokens, MCP schema counted once inside 652): $0.37 on `claude-sonnet-5-5` with prompt caching ($1.81 uncached), $0.73 on `claude-opus-5-5` ($3.62 uncached).

Install and rollback:

    npx shadibrain init --profile standard --dry-run --yes
    npx shadibrain init
    npx shadibrain init --uninstall

Use either `npx shadibrain init` or the Claude Code plugin manifest (`.claude-plugin/plugin.json`), not both, or every hook registers twice. Every install writes a timestamped backup of `~/.claude/settings.json`. MIT licensed. Known limits (static shell lexer rather than a kernel sandbox, no secret scanning inside Bash commands, opt-in pre-commit hook) are documented in SECURITY.md.

Happy to answer questions about the shell lexer, hook protocol edge cases, or the benchmark methodology.
