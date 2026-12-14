# Harness Gaps & Backlog

Tracked architecture proposals derived from harness-engineering reviews. Each entry represents one discrete, measurable improvement with an explicit token-cost estimate before adoption.

1. **Goal block in delegated worker briefs (`Done when`, `Never touch`, `Stop if`)**: Add a fixed three-line goal and abort block to coordinator worker templates.
   - *Estimated cost*: ~100 tokens per worker brief.
   - *Expected gain*: Explicit abort conditions and bounded write scope before a worker edits files.
2. **Shortcut checklist in reviewer briefs**: Enumerate common silent-shortcut failure modes (relaxed assertions, swallowed errors, fake renames, stub returns, comment deletion as a fix) inside code-review prompts.
   - *Estimated cost*: ~60 tokens per review run; 0 tokens elsewhere.
   - *Expected gain*: Higher catch rate on superficial fixes during review passes.
3. **Structured one-line reviewer verdict (`VERDICT: pass|fail`)**: Standardize reviewer output so `src/guards/lifecycle-guards.js` can deterministically verify that a review passed before closing code-changing tasks.
   - *Estimated cost*: ~15 tokens per review plus ~15 lines of hook logic.
   - *Adoption gate*: Implement only if review skips appear in telemetry (measure first by comparing review task spawns against code-changing tasks in `runtime/actions.jsonl`).
4. **Skill listing measurement in `src/core/budget.js`**: Measure installed skill listing descriptions alongside always-loaded rules and hooks so operators have a concrete baseline to prune against.
   - *Estimated cost*: 0 tokens at runtime (`shadibrain budget` / `shadibrain doctor` only).
   - *Status*: Skill description cap auditing (`<=1,536` chars) is enforced in `src/core/doctor.js`; full aggregate listing totals remain tracked for `budget.js`.
5. **Memory prune pass (30-day staleness scan)**: Report vault notes untouched for 30 days following the upkeep policy in [COMPILE_LOOP.md](./COMPILE_LOOP.md).
   - *Estimated cost*: 0 tokens unless invoked on demand.

## Explicitly Not Adopted
- **Unattended cron agent loops**: Conflicts with ShadiBrain's interactive approval and go-gate model.
- **Global formatter hook on every write**: Formatting belongs to project-level scripts and pre-commit chains (`shadibrain precommit install --chain`).
- **Hardcoding a 200,000-token compaction window**: Unverified across model families and provider context-window updates; prefer measured `shadibrain budget` caps instead.
