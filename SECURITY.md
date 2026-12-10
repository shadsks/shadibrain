# Security Policy & Threat Model

## Threat Model

ShadiBrain operates as a local deterministic guardrail layer between an AI coding agent and your workstation.

### What ShadiBrain Protects Against
1. **Accidental Destructive Shell Commands**: Recursive deletes of `/`, drive roots, `$HOME`, `..`, or `*`; force-pushing (`git push -f`, `--force`, `+refspec`, `--mirror`); unguarded destructive database, container, cluster, and IaC commands (26 interactive ask families).
2. **Hardcoded Secret Leakage**: Blocks 14 credential families (private keys, JWTs, GitHub PATs, AWS keys, OpenAI/Anthropic `sk-`, Stripe, Slack, Google API/OAuth, npm/HF/GitLab tokens, Bearer tokens, URL basic auth, generic secret assignments) before they are written to source files or stored in task ledgers.
3. **Runaway Retry / Token Burn Loops**: Detects repeated identical failures (`3x` warn, `4x` block) and edit thrashing (`5x` edits without green tests).
4. **Prompt-Cache Thrashing**: Audits SessionStart hooks for byte-for-byte determinism so volatile timestamps do not silently multiply API bills.

### Known Limitations (Be Honest With Users)
- **Not a kernel sandbox**: `bash-guard.js` is a static shell-word lexer, not an OS container or seccomp jail. It does not evaluate dynamic shell variable indirection (`d=/; rm -rf $d`), arbitrary compiled binaries, or remote scripts piped to `sh`. Combine ShadiBrain with OS containers/sandboxes when running untrusted code.
- **Fail-open on malformed hook JSON**: If a host sends truncated or non-JSON stdin, hooks log to stderr and allow execution so a broken harness never locks you out of your terminal.

## Reporting a Vulnerability or Firewall Bypass

If you discover a shell-lexer bypass, DLP regex ReDoS issue, or unsafe installer behavior:
- Open a GitHub Security Advisory (preferred) or file a minimal reproduction issue with the exact input vector and expected verdict.
- Do not include real credentials in bug reports.
