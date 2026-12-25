# Security Policy & Threat Model

## Threat Model

shadibrain operates as a local deterministic guardrail layer between an AI coding agent and your workstation.

### What shadibrain Protects Against
1. **Accidental Destructive Shell Commands**: Recursive deletes of `/`, drive roots, `$HOME`, `..`, or `*`; force-pushing (`git push -f`, `--force`, `+refspec`, `--mirror`); unguarded destructive database, container, cluster, and IaC commands (26 interactive ask families).
2. **Hardcoded Secret Leakage**: Blocks 14 credential families (private keys, JWTs, GitHub PATs, AWS keys, OpenAI/Anthropic `sk-`, Stripe, Slack, Google API/OAuth, npm/HF/GitLab tokens, Bearer tokens, URL basic auth, generic secret assignments) when written through Claude Code's `Write`, `Edit`, or `MultiEdit` tools or stored in task ledgers, plus staged git diffs when the opt-in `shadibrain precommit install` hook is enabled.
3. **Runaway Retry / Token Burn Loops**: Detects repeated identical failures (`3x` warn, `4x` block) and edit thrashing (`5x` edits without green tests).
4. **Prompt-Cache Thrashing**: Audits SessionStart hooks for byte-for-byte determinism so volatile timestamps do not silently multiply API bills.
5. **Agent Execution Policy (AEP) Capability Lattice (`src/aep/`)**: Optional fail-closed `PreToolUse` admission controller (default-on in `--profile full`) that compiles a cycle-checked capability lattice (`aep-build-policy.js`), denies unlisted tools unless covered by a finite-TTL grant (`grants.json`), enforces `100 KB` verbatim field limits, layers Bash/PowerShell + DLP walls, and writes secret-redacted JSONL audit trails (`aep-journal.jsonl`). See [`docs/guides/AEP_POLICY.md`](docs/guides/AEP_POLICY.md).

### Known Limitations (Be Honest With Users)
- **Not a kernel sandbox**: `bash-guard.js` is a static shell-word lexer, not an OS container or seccomp jail. It does not evaluate dynamic shell variable indirection (`d=/; rm -rf $d`), arbitrary compiled binaries, or remote scripts piped to `sh`. Combine shadibrain with OS containers/sandboxes when running untrusted code.
- **No secret scanning in Bash commands**: The PreToolUse DLP write guard (`lifecycle-guards.js write-guard`) covers Claude Code's `Write`, `Edit`, and `MultiEdit` tools only. `bash-guard.js` does not scan Bash commands for secrets, so a shell command that writes a secret directly (for example `echo KEY=sk-... > .env`) is not blocked by the write guard. Staged commit secret scanning is also opt-in and only runs after `shadibrain precommit install` (or a manual `shadibrain boost precommit` call).
- **Fail-open vs fail-closed boundary**: Standard hooks fail open on malformed host JSON so a broken harness never locks you out of your terminal; `aep-admit.js` in `enforce` mode fails closed (`exit 2`) on malformed JSON and unknown tools, and can be switched to `audit` or `off` via `shadibrain aep switch`.

## Reporting a Vulnerability or Firewall Bypass

If you discover a shell-lexer bypass, DLP regex ReDoS issue, or unsafe installer behavior:
- Open a GitHub Security Advisory (preferred) or file a minimal reproduction issue with the exact input vector and expected verdict.
- Do not include real credentials in bug reports.
