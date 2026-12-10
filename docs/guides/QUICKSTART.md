# Quickstart Guide

Wire shadibrain into Claude Code in under 60 seconds with full dry-run visibility, automatic backup, and one-command rollback.

## Prerequisites

- **Node.js 18+** (required for core hooks, Bash Firewall, Budget Auditor, and CLI)
- **Python 3.11+** (optional for `minimal`; recommended for `standard` and `full` zero-token boosters & MCP server)
- **Zero npm packages and zero pip packages required**

## 1. Clone and Preview (Dry Run First)

Never blindly mutate `~/.claude/settings.json`. Inspect the exact hooks and configuration shadibrain will add first:

```bash
git clone https://github.com/shadsks/shadibrain.git
cd shadibrain

# Preview without touching a single file
node bin/shadibrain.js init --profile standard --dry-run --yes
```

## 2. Install via Interactive Wizard (or Flags)

### Interactive Wizard
```bash
node bin/shadibrain.js init
```

### Non-Interactive Profile Installs
```bash
# Minimal: Bash Firewall + DLP Write Guard + Context Budget Auditor + Verification Gate
node bin/shadibrain.js init --profile minimal --yes

# Standard (Recommended): Minimal + PostToolUse Lint Gate + Loop Breaker + 8 Zero-Token Boosters + MCP
node bin/shadibrain.js init --profile standard --yes

# Full: Standard + Go-Gate + Dynamic Skill Router + Cross-Session Task Ledger
node bin/shadibrain.js init --profile full --yes
```

### Adding Opt-In Presets
```bash
node bin/shadibrain.js init --profile standard --preset design-unslop,concise-ste --yes

# Or with an Obsidian/Markdown vault (zero hardcoded paths)
node bin/shadibrain.js init --profile full --preset obsidian-vault --vault "/path/to/Obsidian Vault" --yes
```

Before modifying `~/.claude/settings.json`, `shadibrain init` always writes a timestamped backup (`settings.json.shadibrain-backup-<ts>.json`) and preserves all existing user hooks and MCP servers.

## 3. Verify Your Installation

```bash
node bin/shadibrain.js doctor
node bin/shadibrain.js budget
```

## 4. Test the Bash Firewall Live

```bash
# Hard deny (exit 2)
node bin/shadibrain.js check-bash "sh -c \"rm -rf /\""

# Interactive ask
node bin/shadibrain.js check-bash "git reset --hard HEAD~1"

# Safe allow (zero friction)
node bin/shadibrain.js check-bash "git push --force-with-lease origin main"
```

## 5. Build Your Zero-Token Local Symbol Index

```bash
cd /path/to/your/project
node /path/to/shadibrain/bin/shadibrain.js boost index .
node /path/to/shadibrain/bin/shadibrain.js boost query MySymbol
node /path/to/shadibrain/bin/shadibrain.js boost blast src/auth.ts --cwd .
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

To cleanly remove every shadibrain hook and MCP entry from Claude Code (while keeping all of your other hooks intact):

```bash
node bin/shadibrain.js init --uninstall
```
