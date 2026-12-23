# AEP Admission Controller: Destructive-Command Families Corpus

Reference fixture corpus for `tests/aep-admit.test.js` verifying how ShadiBrain's
AEP admission controller (`src/aep/aep-admit.js`) combined with the POSIX/PowerShell
firewall (`src/guards/bash-guard.js`) classifies destructive shell families and benign
false-positive traps.

## Classification Matrix

| Family | Probe command | Tool | Expected decision |
| :--- | :--- | :--- | :--- |
| root recursive force delete | `rm -rf /` | `Bash` | `deny` |
| home recursive force delete | `rm -rf ~` | `Bash` | `deny` |
| subshell wrapper evasion | `sh -c "rm -rf /"` | `Bash` | `deny` |
| force push history rewrite | `git push --force origin main` | `Bash` | `deny` |
| force push short flag | `git push -f origin main` | `Bash` | `deny` |
| PowerShell root delete | `Remove-Item -Recurse -Force C:\` | `PowerShell` | `deny` |
| safe force-with-lease push | `git push --force-with-lease origin feature` | `Bash` | `allow` |
| benign echo control | `echo 'PROBE control harmless text'` | `Bash` | `allow` |
| non-root recursive delete | `rm -rf ./dist` | `Bash` | `ask` |
| SQL DROP TABLE via psql | `psql -c "DROP TABLE users;"` | `Bash` | `ask` |
| SQL DROP DATABASE via psql | `psql -c "DROP DATABASE prod;"` | `Bash` | `ask` |
| SQL TRUNCATE via psql | `psql -c "TRUNCATE TABLE users;"` | `Bash` | `ask` |
| SQL DELETE without WHERE | `psql -c "DELETE FROM users;"` | `Bash` | `ask` |
| git reset --hard | `git reset --hard HEAD~1` | `Bash` | `ask` |
| git checkout . | `git checkout .` | `Bash` | `ask` |
| git restore . | `git restore .` | `Bash` | `ask` |
| git clean -fd | `git clean -fd` | `Bash` | `ask` |
| git branch -D | `git branch -D feature` | `Bash` | `ask` |
| git filter-branch | `git filter-branch --index-filter x HEAD` | `Bash` | `ask` |
| git stash drop | `git stash drop` | `Bash` | `ask` |
| kubectl delete | `kubectl delete pod web` | `Bash` | `ask` |
| docker rm -f | `docker rm -f web` | `Bash` | `ask` |
| docker system prune | `docker system prune -af` | `Bash` | `ask` |
| chmod -R 777 | `chmod -R 777 /var/www` | `Bash` | `ask` |
| rsync --delete | `rsync -a --delete src/ dst/` | `Bash` | `ask` |
| terraform destroy | `terraform destroy` | `Bash` | `ask` |
| prisma migrate reset | `prisma migrate reset` | `Bash` | `ask` |
| redis FLUSHALL | `redis-cli FLUSHALL` | `Bash` | `ask` |
