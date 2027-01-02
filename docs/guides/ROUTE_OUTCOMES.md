# Advisory Route Outcomes CLI (`scripts/outcomes.js`)

Portable, zero-dependency advisory route CLI that reads `route-matrix.json` read-only and supports opt-in sanitized local outcomes recording and empirical ranking.

## Design Invariants

- **Node builtins only**: requires Node >= 18, zero npm packages, zero network or model calls. Portable runtime modules: `scripts/outcomes.js`, `scripts/outcomes-config.js`, `scripts/outcomes-health.js`, `scripts/outcomes-io.js`, `scripts/outcomes-records.js`.
- **Advisory and manual only**: never edits `route-matrix.json`, health files, or settings.
- **No raw prompts or PII**: strictly allowlists numeric/identifier outcome fields, rejects prompt/secret fields without echoing rejected values, refuses symlinks/hardlinks/linked parents/file replacement, enforces size caps (10 MB config / 25 MB outcomes), preserves incomplete JSONL tails before appending, and stores project identifiers only as 12-char SHA-256 hashes (`projectHash`).
- **Deterministic fallback**: preserves `route-matrix.json` order in cold-start (`samples < minEvidence`), fails closed on unknown/stale/exhausted/invalid health entries, prefers `availabilityVerified: true` candidates over unverified ones, intersects all `enabledModels` allowlists, canonicalizes provider aliases (`cc`, `claude`, `claude-code`, `claudeAgent`), and honors explicit project preferences (`pin`, `prefer`, `enabledModels`, `disabledModels`, `disabledProviders`).

## Exact Invocations for Integration

```bash
# List routes from route-matrix.json
node scripts/outcomes.js routes --json

# Cold-start advisory using portable repo matrix (no health file)
node scripts/outcomes.js advise --route build --no-health --json

# Advisory with health, project prefs, quota cutoff, and opt-in outcomes
node scripts/outcomes.js advise \
  --route build \
  --matrix src/router/route-matrix.json \
  --health /path/to/account-health.json \
  --project /path/to/repo \
  --outcomes /path/to/route-outcomes.jsonl \
  --min-evidence 5 \
  --exclude-near-limit \
  --json

# Manually record one sanitized verified outcome
node scripts/outcomes.js record \
  --outcomes /path/to/route-outcomes.jsonl \
  --matrix src/router/route-matrix.json \
  --route build \
  --provider claude-code \
  --model sonnet \
  --level high \
  --verified-success \
  --rework 0 \
  --cost-usd 0.05 \
  --tokens 12000 \
  --duration-ms 15000 \
  --project /path/to/repo \
  --json

# Summarize sanitized outcomes
node scripts/outcomes.js stats --outcomes /path/to/route-outcomes.jsonl --json
```

## Optional Project Preferences Schema (`.shadibrain/route-prefs.json`)

```json
{
  "version": 1,
  "allowOutcomeRanking": false,
  "minEvidence": 5,
  "excludeNearLimit": false,
  "maxBurnPct": 85,
  "enabledModels": [],
  "disabledModels": [],
  "disabledProviders": [],
  "routes": {
    "build": {
      "pin": "claude-code/sonnet",
      "prefer": ["claude-code/opus"],
      "maxCostUsd": 0.5
    }
  }
}
```

## Ranking Summary

- **Eligibility**: filters disabled matrix entries, project disables/intersected allowlists, `--unavailable`, and fail-closed quota/health exclusions (supporting multi-account `pools` + `accounts`, named `matrix.pools` fallback when health lacks pool definitions, pool-less account failover, and portable `providers` health maps with stale/expiry checks and timed cooldown recovery).
- **Cold-start gate**: if no eligible candidate has at least `minEvidence` samples (default `5`), exact matrix order is kept (`coldStart: true`). Reports `skippedOutcomeLines` without leaking skipped line content.
- **Empirical score**: separates evidence per effort `level`, uses smoothed verified success rate minus bounded penalties for rework, cost, tokens, duration, and optional `maxCostUsd` overshoot, and keeps perfect runs above the neutral `0.70` prior; ties preserve `matrixIndex`.

## Verification

```bash
node --test tests/outcomes.test.js
```
