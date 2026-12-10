# Bash & PowerShell Firewall (`src/guards/bash-guard.js`)

Claude Code's built-in `permissions.deny` glob rules are easy for an agent to accidentally bypass via global git flags (`git --no-pager push -f`), shell wrappers (`sudo rm -rf /`, `sh -c "rm -rf /"`), ANSI-C escapes (`rm -rf $'\x2f'`), or PowerShell aliases (`Remove-Item -Recurse C:\`). Meanwhile, naive regex blocklists suffer from infuriating false positives on benign commit messages (`git commit -m "never run git push --force"`).

ShadiBrain's Bash Firewall solves both problems with a **500-line zero-dependency shell-word lexer** that runs in **0.006 ms (p50) / 0.017 ms (p95)**.

## How the Lexer Works

1. **Dual-Mode Tokenization**:
   - **Bash / POSIX mode**: Parses single quotes, double quotes, backslash escapes, ANSI-C `$'...'` hex/octal/Unicode escapes, locale `$"..."`, command substitutions `$(...)` and backticks, comments `#`, redirections (`>`, `2>&1`, `&>`, glued `/>/dev/null`, leading `>/dev/null rm -rf /`), and heredoc bodies (`<<EOF`, `<<'EOF'`, `<<-EOF`, skipped safely so text inside heredocs never triggers false positives).
   - **PowerShell / cmd literal mode**: Keeps backslashes as literal Windows path separators (`C:\Users\dev\`), treats backticks as PowerShell line continuations and escapes, and supports cmd switches (`/s`, `/s/q`).
2. **Wrapper Unwrapping**:
   - Strips leading environment assignments (`FOO=1`), shell reserved keywords (`if`, `then`, `do`, `{`), and execution wrappers (`sudo`, `doas`, `env`, `env -S`, `env -iS`, `timeout`, `nice`, `ionice`, `nohup`, `exec`, `stdbuf`, `watch`, `xargs`, `busybox`, `runuser`, `npx`, `pnpx`, `bunx`, `npm exec`, `pnpm dlx`, `bun x`).
   - Extracts container inner commands from `docker exec`, `docker compose exec`, and `kubectl exec <pod> -- <cmd>`.
3. **Recursive Inline Script Inspection**:
   - Recursively lexes inline scripts passed to `sh -c`, `bash -lc`, `zsh -c`, `su -c`, `runuser -c`, `pwsh -Command`, `powershell -c`, `cmd /c`, and `eval`, up to `MAX_DEPTH = 8`. Deeper nesting returns a hard `deny` (`TooDeep`).

## Hard Deny Rules (Blocked Unconditionally)

| Category | Examples Blocked | Safe Alternatives Allowed |
| :--- | :--- | :--- |
| **Filesystem / Drive Root Delete** | `rm -rf /`, `rm -rf /*`, `rm -rf /mnt/c`, `Remove-Item -Recurse C:\`, `cmd /c 'rd /s/q C:\'` | `rm -f single.txt`, `ls -la /` |
| **User Home / Parent / Wildcard Delete** | `rm -rf ~`, `rm -rf "$HOME/"`, `rm -rf *`, `rm -rf ../*`, `rm -rf $HOME/..` | `rm -rf ./dist` (triggers `ask`, not `deny`) |
| **Force Push & History Rewrite** | `git push -f`, `git push --force`, `git --no-pager push -fu origin main`, `git push origin +main`, `git push --mirror` | `git push --force-with-lease`, `git push --force-if-includes`, `git commit -m "avoid push -f"` |
| **Excessive Obfuscation Depth** | 9+ nested `sh -c` layers | Normal scripts & subshells |

## Interactive Ask Rules (26 Destructive Command Families)

When a command is destructive yet legitimately needed occasionally, `bash-guard.js` emits `permissionDecision: "ask"` so the user confirms before execution:

- **Git**: `git reset --hard`, `git checkout .`, `git restore .` (worktree), `git clean -f` (not `-n`), `git branch -D`, `git filter-branch`, `git stash drop`.
- **SQL Clients** (`psql`, `pgcli`, `mysql`, `mycli`, `mariadb`, `sqlite3`, `sqlcmd`, `invoke-sqlcmd`, `sqlplus`, `duckdb`, `usql`, `clickhouse-client`): `DROP DATABASE`, `DROP SCHEMA`, `DROP TABLE`, `TRUNCATE`, and `DELETE FROM` without a `WHERE` clause.
- **Containers & Orchestration**: `docker system prune`, `docker rm -f`, `docker container rm -f`, `kubectl delete` (unless `--dry-run`).
- **Infra, DB & Cache**: `terraform destroy`, `terraform apply -destroy`, `prisma migrate reset`, `redis-cli FLUSHALL/FLUSHDB`, `dropdb`.
- **Filesystem & Permissions**: non-root recursive `rm -r` / `Remove-Item -Recurse` / `rd /s`, `find -delete`, `rsync --delete` (unless `--dry-run`), `chmod -R 777` or `o+w`, `dd of=/dev/...` (except `/dev/null`), `mkfs*`, `shred`.

## Testing Any Command from the CLI

```bash
node bin/shadibrain.js check-bash "sudo -u root env -iS 'rm -rf /'"
# Output: DENY: recursive delete of the filesystem root (/)

node bin/shadibrain.js check-bash "Remove-Item -Recurse C:\Temp\cache" --powershell
# Output: ASK: recursive delete
```

## Known Static Analysis Limits

See [SECURITY.md](../../SECURITY.md) for the full threat model: `bash-guard.js` does not evaluate dynamic shell variable assignment indirection (`d=/; rm -rf $d`), shell aliases, or remote scripts piped to `sh`. Always pair agent hooks with OS-level isolation for untrusted repositories.
