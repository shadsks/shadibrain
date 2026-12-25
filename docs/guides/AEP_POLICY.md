# Agent Execution Policy (AEP) Lattice Firewall

ShadiBrain includes a zero-dependency local **Agent Execution Policy (AEP)** admission controller (`src/aep/`) that enforces a compiled capability lattice on every `PreToolUse` call.

AEP is **opt-in** in `minimal` and `standard` profiles and enabled by default in `--profile full` (`guards.aepLattice: true`).

---

## Architecture

1. **Base Capability Lattice (`src/aep/lattice.base.yaml`)**: Declares the directed action hierarchy (`root:ping` -> `action:read|write|exec`, `ucm:receipt`) and default agent permissions.
2. **Tool Allowlist (`src/aep/tools.txt`)**: Lists every permitted host tool name (`Read`, `Edit`, `Bash`, MCP tools, etc.). Tools absent from `tools.txt` (and without an active temporary grant) are denied fail-closed in `enforce` mode.
3. **Policy Compiler (`src/aep/aep-build-policy.js`)**: Validates lattice schema, runs 3-color DFS cycle detection across `parents`/`children`, and emits:
   - `policy.json`: O(1) runtime lookup table with canonical `sha256` hash.
   - `lattice.yaml`: merged AEP 2.9 YAML lattice.
   - `caw-claude-code.gap`: AEP hub grant manifest.
4. **Admission Controller (`src/aep/aep-admit.js`)**: Evaluates each tool call against:
   - Capability allowlist + active non-expired TTL grants (`grants.json`).
   - `100 KB` verbatim field byte cap.
   - Bash/PowerShell firewall (`src/guards/bash-guard.js`) for destructive commands.
   - 15-pattern DLP scanner (`src/core/lib.js`) for hardcoded secrets on file writes.
5. **Redacted Audit Journal (`aep-journal.jsonl`)**: Appends one JSONL entry per call with all secrets scrubbed through `redact()` before writing to disk.

---

## Runtime Modes

Switch modes anytime with `shadibrain aep switch <mode>` (persisted in `<aepDir>/mode.json`; overridden by `SHADIBRAIN_AEP_MODE`):

| Mode | Behavior on Deny | Audit Journal | Use Case |
| :--- | :--- | :--- | :--- |
| `enforce` (default) | Fail-closed (`exit 2`, tool does not run) | Written | Production daily driving |
| `audit` | Logs verdict, allows tool (`exit 0`) | Written | Rollout & dry-run observation |
| `off` | Immediate bypass (`exit 0`) | Skipped | Emergency kill switch |

---

## Operator CLI Workflow

```bash
# 1. Compile policy lattice into ~/.claude/shadibrain/aep/
shadibrain aep build ~/.claude/shadibrain/aep

# Or use the cross-platform apply script (POSIX sh / PowerShell)
sh src/aep/aep-apply-policy.sh
powershell -File src/aep/aep-apply-policy.ps1 -Mode enforce

# 2. Dry-run probe a tool call without executing or writing to the journal
shadibrain aep probe --tool Bash --command "rm -rf /" --json

# 3. Grant a temporary scoped capability with TTL (max 7d)
shadibrain aep allow grant CustomDeployTool --ttl 15m --reason "release window"
shadibrain aep allow list
shadibrain aep allow revoke CustomDeployTool

# 4. Switch enforcement mode
shadibrain aep switch audit
shadibrain aep switch enforce

# 5. Tail and filter the secret-redacted audit journal
shadibrain aep tail --decision deny --family DestructiveShell --limit 20
```

---

## Audit Trail Format (`aep-journal.jsonl`)

Each line in `<aepDir>/aep-journal.jsonl` is a single JSON object:

```json
{
  "ts": "2026-12-25T02:00:00.000Z",
  "mode": "enforce",
  "decision": "deny",
  "enforcedDecision": "deny",
  "tool": "Write",
  "actionPath": "claude:Write",
  "sessionId": "session-123",
  "inputBytes": 148,
  "inputSha256": "a1b2c3...",
  "walls": [
    { "id": "SecretDLP", "reason": "hardcoded secret detected (github-token)" }
  ],
  "reason": "SecretDLP: hardcoded secret detected (github-token)"
}
```

### Security & Bypass Resistance Guarantees
- **Fail-closed on unknown tools and malformed JSON** in `enforce` mode (`exit 2`).
- **Cycle-free lattice**: `aep-build-policy.js` rejects any cyclic `parents`/`children` edge before emitting `policy.json`.
- **Zero secret leakage in audit logs**: Every `reason` and `walls[].reason` string passes through `redact()` before appending to `aep-journal.jsonl`.
- **Bounded grants**: Temporary grants in `grants.json` enforce finite TTLs (`<= 7d`) and are ignored automatically once `expiresAt <= now`.
- **Known limits**: AEP operates at the agent hook boundary (not a kernel seccomp/container sandbox). Combine with OS isolation when executing untrusted code.
