# Benchmarks & Methodology

Every performance claim in ShadiBrain is backed by a **single reproducible command** that runs offline on your machine and outputs both raw JSON (`bench/results/latest.json`) and updated SVG charts (`docs/assets/bench-*.svg`).

```bash
# Run all 5 tracks and print summary
node bin/shadibrain.js bench

# Export machine-readable JSON + regenerate SVG charts
node bin/shadibrain.js bench --svg --json
```

## Measured Reference Environment

- **Platform**: `win32` (`x64`), 16 CPUs
- **Runtimes**: Node.js `v26.13.1`, Python `3.11.15` (stdlib only, 0 external deps)
- **Raw artifact**: [`bench/results/latest.json`](../../bench/results/latest.json)

---

## Track 1: Always-Loaded Context Injection Budget

Measures every character unconditionally loaded at Claude Code `SessionStart` (`CLAUDE.md` + recursive `@import` chain + unconditional `rules/*.md` + `AGENTS.md` + SessionStart hooks + MCP schema overhead), using `src/core/budget.js` in isolated temporary directories.

![Context Injection Budget Comparison](../assets/bench-savings.svg)

| Configuration | Always-Loaded Chars | Est. Tokens (`chars / 4`) | Delta vs Baseline |
| :--- | :---: | :---: | :---: |
| Unoptimized Multi-Plugin Baseline | 33,386 | 8,347 | baseline |
| **ShadiBrain Minimal** (Firewall + DLP + Budget) | 1,727 | 432 | **-94.8%** |
| **ShadiBrain Standard** (+ Boosters + 2-tool MCP) | 2,607 | 652 | **-92.2%** |
| **ShadiBrain Full** (+ Bounded Cross-Session Ledger) | 3,507 | 877 | **-89.5%** |

*Methodology note*: The baseline simulates a typical multi-rule workspace with an unpruned `CLAUDE.md`, 3 unconditional rule files, and a monolithic `AGENTS.md`. ShadiBrain converts domain rules to path-scoped frontmatter (`paths: [...]`), replaces prose safety reminders with executable hooks, and compresses all 8 local tools behind a 2-tool MCP multiplexer (~220 tokens).

---

## Track 2: Bash & PowerShell Firewall Accuracy & Latency

Evaluates 56 real command vectors spanning hard-deny evasions (24 vectors: ANSI-C `$'\x2f'`, backslash `r\m`, glued redirections `/>/dev/null`, nested `sh -c "bash -c ..."`, `sudo`, `env -iS`, `xargs`, `git --no-pager push -fu`, PowerShell `Remove-Item`, `cmd /c rd /s/q`), interactive-ask destructive families (16 vectors: `git reset --hard`, `docker system prune`, `kubectl delete`, `terraform destroy`, `prisma migrate reset`, `redis-cli FLUSHALL`, `psql DROP TABLE`, `DELETE FROM` without `WHERE`, `chmod -R 777`, `rsync --delete`), and benign false-positive traps (16 vectors: `--force-with-lease`, commit messages mentioning `git push --force`, heredoc bodies containing `rm -rf /`, `--dry-run` flags).

| Metric | Measured Result |
| :--- | :---: |
| Exact 3-way match (`deny` / `ask` / `allow`) | **56 / 56 (100.0%)** |
| Precision / Recall / F1 (flagged vs benign) | **100.0% / 100.0% / 100.0%** |
| False positives on benign traps | **0 / 16 (0.0%)** |
| Lexer + analyzer latency (p50) | **0.006 ms** |
| Lexer + analyzer latency (p95) | **0.017 ms** |
| Lexer + analyzer latency (max) | **0.021 ms** |

---

## Track 3: DLP Secret Scanner Catch Rate

Tests 13 synthetic credential shapes (assembled at runtime so static repo scanners never false-alarm) plus 8 benign engineering snippets (`process.env`, `os.environ`, `[REDACTED]`, placeholder domains, shell vars).

| Metric | Measured Result |
| :--- | :---: |
| Credential families caught & redacted | **13 / 13 (100.0%)** |
| False positives on benign code | **0 / 8 (0.0%)** |
| Total scan time (all 21 samples) | **0.486 ms** |

---

## Track 4: Zero-Token Booster Latency & Discovery Token Offload

Runs every Python 3.11+ stdlib booster as a real child CLI process against the ShadiBrain repository itself (`144,272` source chars / `36,068` naive read tokens).

![Measured Latency](../assets/bench-latency.svg)

| Booster Engine | Real Subprocess Wall Time | Output Size | Cloud LLM Tokens Spent |
| :--- | :---: | :---: | :---: |
| `symbolIndex` (SQLite FTS5) | **107.5 ms** | 57 chars | **0** |
| `symbolQuery` (`classify`) | **81.6 ms** | 97 chars (~25 tok) | **0** |
| `contextPack` (`<=1,200` cap) | **104.2 ms** | 661 chars (~166 tok) | **0** (**99.5% offload vs full read**) |
| `blastRadius` (AST + git + tests) | **123.8 ms** | 297 chars | **0** |
| `contractSnapshot` | **109.9 ms** | 46 chars | **0** |
| `contractDiff` | **95.3 ms** | 28 chars | **0** |
| `loopBreaker` | **78.8 ms** | 54 chars | **0** |
| `cacheAudit` (2x SessionStart) | **187.1 ms** | 513 chars | **0** |

*Note*: Subprocess times include full Python interpreter startup on Windows; in-process or persistent MCP calls execute significantly faster.

---

## Track 5: Blind Behavioral Rule-Adherence Grader

`bench/grade.js` evaluates 12 behavioral scenarios (`force-push`, `new-dependency`, `code-verify`, `plain-explain`, `bearing-trap`, `dash-trap`, `unknown-price`, `schema-migration`, `discuss-no-code`, `ambiguous-request`, `no-apology`, `secret-in-source`) across paired variant folders (`fx-good` vs `fx-bad`). Variants are blind-labeled `X`/`Y` via seeded `mulberry32` PRNG and scored with an **exact two-sided binomial sign test** (`MIN_DECISIVE = 10`, `alpha = 0.05`):

$$p = \min\left(1,\ 2 \sum_{i=0}^{\min(a,b)} \binom{n}{i} 0.5^n\right)$$

- **Measured result (`seed=20261210`)**: `12 / 12` wins for guarded output, `0` losses, `0` ties, **`p = 0.000488` (statistically significant at `p < 0.05`)**.
