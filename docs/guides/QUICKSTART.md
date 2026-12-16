# Quickstart Guide

Wire shadibrain into Claude Code in under 60 seconds with full dry-run visibility, automatic backup, and one-command rollback.

## Plain-English Summary (No Jargon)

If you just want to know what happens when you install ShadiBrain:

1. **It makes a backup first:** Before changing your Claude Code settings, ShadiBrain saves a timestamped copy so nothing is ever lost.
2. **It adds local checks:** Destructive terminal commands are blocked or ask for confirmation, hardcoded password and API-key writes are blocked, and 15 local tools help the agent find and edit code without using extra model tokens.
3. **You stay in complete control:** Every check has an instant off-switch, and `npx shadibrain init --uninstall` cleanly removes everything without touching your other settings.

## Prerequisites

- **Node.js 18+** (required for core hooks, Bash Firewall, Budget Auditor, and CLI)
- **Python 3.11+** (optional for `minimal`; recommended for `standard` and `full` zero-token boosters & MCP server)
- **Zero npm packages and zero pip packages required**

## 1. Preview Without Touching Any Files (Dry Run First)

Never blindly mutate `~/.claude/settings.json`. Inspect the exact hooks, self-contained `~/.claude/shadibrain/app` runtime path, and configuration `shadibrain` will wire first:

```bash
# Preview via npx (no git clone required)
npx shadibrain init --profile standard --dry-run --yes
```

## 2. Install via Interactive Wizard (or Flags)

### Interactive Wizard
```bash
npx shadibrain init
```

### Non-Interactive Profile Installs
```bash
# Minimal: Bash Firewall + DLP Write Guard + Context Budget Auditor + Verification Gate
npx shadibrain init --profile minimal --yes

# Standard (Recommended): Minimal + PostToolUse Lint Gate + Loop Breaker + 15 Zero-Token Boosters + MCP
npx shadibrain init --profile standard --yes

# Full: Standard + Go-Gate + Dynamic Skill Router + Cross-Session Task Ledger
npx shadibrain init --profile full --yes
```

### Adding Opt-In Presets
```bash
npx shadibrain init --profile standard --preset design-unslop,concise-ste --yes

# Or with opt-in redacted session summaries (standalone, no vault required)
npx shadibrain init --profile standard --session-capture --yes

# Or with an Obsidian/Markdown vault (zero hardcoded paths)
npx shadibrain init --profile full --preset obsidian-vault --vault "/path/to/Obsidian Vault" --yes
```

Before modifying `~/.claude/settings.json`, `shadibrain init` always writes a timestamped backup (`settings.json.shadibrain-backup-<ts>.json`) and preserves all existing user hooks and MCP servers.

## 3. Verify Your Installation

```bash
node bin/shadibrain.js doctor
node bin/shadibrain.js budget
node bin/shadibrain.js statusline
node bin/shadibrain.js statusline --json
```

### Wire the Live Statusline into Claude Code

To show your active profile, git branch + dirty state, model, context window %, and always-loaded injection budget in Claude Code's footer, point `statusLine.command` in `~/.claude/settings.json` to:

```json
{
  "statusLine": {
    "type": "command",
    "command": "node ~/.claude/shadibrain/app/src/core/statusline.js"
  }
}
```

Use `--compact` (or terminals narrower than 80 columns) to hide the model and telemetry bar automatically.

## 4. Test the Bash Firewall Live

```bash
# Hard deny (exit 2)
node bin/shadibrain.js check-bash "sh -c \"rm -rf /\""

# Interactive ask
node bin/shadibrain.js check-bash "git reset --hard HEAD~1"

# Safe allow (allowed without prompt)
node bin/shadibrain.js check-bash "git push --force-with-lease origin main"
```

## 5. Try the Zero-Token Local Helpers (Boosters)

```bash
cd /path/to/your/project
node /path/to/shadibrain/bin/shadibrain.js boost index .
node /path/to/shadibrain/bin/shadibrain.js boost query MySymbol
node /path/to/shadibrain/bin/shadibrain.js boost blast src/auth.ts --cwd .
node /path/to/shadibrain/bin/shadibrain.js boost autofix detect src/app.py --json
node /path/to/shadibrain/bin/shadibrain.js boost precommit --cwd .
node /path/to/shadibrain/bin/shadibrain.js boost sandbox preflight --cwd . --isolated
```

## 6. Instant Off-Switches & Clean Uninstall

Every guard has an environment-variable kill switch for emergencies:

| Variable | Effect when set to `0` |
| :--- | :--- |
| `SHADIBRAIN_BASH_GUARD=0` | Disables Bash/PowerShell Firewall |
| `SHADIBRAIN_DLP_GUARD=0` | Disables PreToolUse DLP secret write blocker |
| `SHADIBRAIN_LINT_GATE=0` | Disables PostToolUse linter & secret dispatcher |
| `SHADIBRAIN_LOOP_BREAKER=0` | Disables runaway error/edit-thrash circuit breaker |
| `SHADIBRAIN_GO_GATE=0` | Disables autonomous build-worker Go-Gate |
| `SHADIBRAIN_VERIFY_GATE=0` | Disables SubagentStop verification check |
| `SHADIBRAIN_SKILL_ROUTER=0` | Disables SessionStart/SubagentStart skill router |
| `SHADIBRAIN_SESSION_CAPTURE=0` | Disables opt-in SessionEnd/PreCompact session capture hook |

To cleanly remove every shadibrain hook and MCP entry from Claude Code (while keeping all of your other hooks intact):

```bash
node bin/shadibrain.js init --uninstall
```
