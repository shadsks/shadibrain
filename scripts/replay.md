# Synthetic sb-engine replay

Run from this directory (`bin` in the installation or `scripts` in the checkout).
Use a trusted native `sb-engine` binary. Windows requires `sb-engine.exe`.
The checkout's `shadibrain-engine` is a different program.
The runner uses Node built-ins. The adjacent context probe needs Node with `node:sqlite`.

## Run

PowerShell on Windows

```powershell
$engine = Join-Path $HOME '.claude/superbrain/engine/target/release/sb-engine.exe'
$out = Join-Path ([IO.Path]::GetTempPath()) ("replay-" + [guid]::NewGuid())
node ./replay.js --engine "$engine" --runs 5 --out "$out"
$LASTEXITCODE
node --test ./replay.test.js
```

POSIX shell

```sh
engine="$HOME/.claude/superbrain/engine/target/release/sb-engine"
out="$(mktemp -d)/baseline"
node ./replay.js --engine "$engine" --runs 5 --out "$out"
echo "$?"
node --test ./replay.test.js
```

- Supply `--engine` explicitly. The runner checks the resolved filename and records SHA-256 and modification time.
  Verify the hash against a trusted build. A filename alone cannot authenticate a binary.
- `--runs` accepts integers 1 through 100 and defaults to 5. Every input runs that many times.
- `--out` reserves a new directory. Existing paths fail before the first command.
  Keep previous baselines intact. Choose a fresh directory for every comparison.
- `--json` prints the full report instead of Markdown. Both formats include inline raw evidence without `--out`.
- `--context` selects a trusted JavaScript probe. An invalid explicit path is an error.
  A missing default sibling produces a visible skip.
- `--help` shows usage. Duplicate or unknown options are errors.

Exit 0 means all executed checks passed. Exit 1 preserves reports for failed or unsupported checks.
Exit 2 indicates invalid arguments, setup or output errors.

## Checks

| Engine | Required behavior |
| --- | --- |
| 276 | Classify Cargo tests as real verification and echo as noise. |
| 472 | Flag an added skipped test and accept the clean assertion. |
| 372 | Flag an unquoted PowerShell chain and accept the quoted literal. |
| 44 | Require one rule-only hit, fail verdict and no echoed key for the full synthetic marker. The short marker and benign log must pass with zero hits. |
| 721 | Pass the complete JSON snapshot. With proof rc 1, only step 483 fails. Both prose controls must report missing_input. |

All cases require the expected engine identity. Error responses and inconsistent results fail.
Catalog metadata, declared unavailable implementations and the legacy static Rust fusion pass count as unsupported.
A launch error, timeout, nonzero exit, invalid JSON or semantic drift fails even when later runs succeed.
Comparison sorts object keys, preserves array order and replaces the isolated root in paths.
It ignores timestamps, elapsed and wall times, request and run IDs and process IDs.
Original bytes and hashes stay available.

The context probe seeds one local ledger entry before retrieval.
It requires a successful seed, a populated temporary database, strict read-only scope and the original constraint.
Exactly one item must match the seeded ID, title and locator. A failed seed stops retrieval and fails the probe.

## Evidence and interpretation

The output contains `baseline-report.json`, `baseline-report.md` and `raw/*.json`.
Each bundle records every invocation, arguments, status, wall time, streams, byte lengths and SHA-256 hashes.
For non-UTF-8 streams use the corresponding `*_base64` field to recover the exact bytes.
Without files, parse each `raw_inline` string as JSON. Hash the original string before parsing.

- `model_visible_bytes` sums actual stdout and stderr from the first run of each measured input, including trailing whitespace.
- `compacted_bytes` measures the UTF-8 serialization of `compacted_evidence` with `JSON.stringify` and no indentation.
- `bytes_saved` subtracts compact bytes from stream bytes. Negative values mean growth.
  `reduction_pct` is null for an empty stream baseline.
- `bundle_bytes` adds repeat streams, seed streams and bundle overhead to measured streams.
  Overhead includes arguments, JSON escaping, metadata and formatting.
- `engine_summary` covers only the five fixtures. `summary` also includes the context probe.
  Compact evidence summarizes decisions and points to raw data. It omits full retrieved content.
  These differences measure representation size. They do not establish token savings or equivalent retrieval quality.
- Wall percentiles include all measured repetitions and exclude seed setup.

## Isolation boundary

The runner supplies a small environment allowlist and a fresh working directory per invocation of replay.
Both `SHADIBRAIN_DB_PATH` and `SB_DB_PATH` point to one temporary database.
`SHADIBRAIN_HOME`, `SB_ACTIVATION_PATH`, routing, account health, vault, profile, application and temporary paths stay under the same root.
Windows children receive the system directory variables. Cleanup runs before exit.
The runner does not enforce network or filesystem isolation. Run only trusted executables and probes.

## Staged selection integration (T73/T74)

Both original sets matched by SHA-256. After review, place replay.js, selection.js,
replay.test.js, selection.test.js and replay.md together in either bin or scripts.
Keep the previous files for rollback. No dependency or configuration changes.
Run node --test replay.test.js selection.test.js with TEMP, TMP, HOME and
USERPROFILE pointing to a disposable directory. Tests use synthetic children only.
The replay CLI still requires a trusted executable and does not block its network.

Report schema 2 retains legacy compacted_evidence and signed bytes_saved.
selection measures a separate reversible alternative per first measured stream.
Totals exclude setup, repeats, report metadata and artifact serialization.
The report records hashes and sizes. It does not replace the original bundles.
Failures on later runs remain in verdicts and bundles. A per-report JSON cache
shares successful parses and errors by exact stdout text. Exit checks run every time.

For local CLI bytes, call const {select,recover} = require("./selection").
Pass a Buffer to select. Use result.output with its mode and digest metadata.
Raw wins ties, invalid UTF-8 and expansion. Runs encode [count,line] pairs.
An integer line points to the first literal run by zero-based index.
Newlines, whitespace, diagnostics and constraints survive byte-for-byte.
Only smaller verified round trips qualify. Digest errors fail closed.
Use recover(result) on trusted local results. For replay recovery, verify
raw_sha256 against the artifact or raw_inline, parse the array, filter !setup
and run === 1, then match case_id and stream. Decode stream_base64 when
present, otherwise UTF-8 encode the stream. Verify its recorded SHA-256.
Reapply select and compare chosen_sha256. Never discard the original bundle.

Synthetic measurements in green.log (raw / proposed / chosen bytes)
- Small 2 / 10 / 2
- Invalid UTF-8 3 / 3 / 3 (proposal bypassed)
- Unicode 1200 / 24 / 24
- Repeated CLI progress with diagnostics 950049 / 105 / 105
- Context JSON 51 / 67 / 51

These measure stream bytes only. No model was invoked.
