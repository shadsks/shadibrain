# Provider doctor

Run from this folder with Node 20 or later.

    node --test doctor.test.cjs
    node doctor.cjs --live
    node doctor.cjs --live --manifest ./evidence.json
    node doctor.cjs manifest.json

Exit 0 means no detected findings. Exit 1 means findings or core telemetry gaps.
Exit 2 means invalid input or an unreadable required resource. Unknown incident categories do not change the exit code.

Live mode checks Claude settings, Codex hooks, sorted Antigravity profile directories
(minimum two), then the ShadiBrain Antigravity adapter. Index identifies input order.
Only live mode starts the fixed local sb-engine.exe activation summary command.
It uses a five-second timeout, no shell and a 1 MiB output cap.
No hook commands run. Output excludes paths, commands, identifiers and raw errors.

Live mode reads a manifest only with one explicit --manifest FILE after --live.
Use a trusted JSON file with a preflight object as shown below. Other top-level fields are ignored.
Relative manifest paths resolve from the working directory. Evidence files resolve beside the manifest.
Missing or malformed manifests and invalid options exit 2. Invalid evidence leaves affected counts unknown.
Live provider, telemetry, PID and baseline log checks stay unchanged.

Portable example (paths relative to the manifest)

    {
      "profiles": [{"provider":"codex","file":"hooks.json"}],
      "tools":["sb-engine","rtk","node"],
      "summary":"activation-summary.json",
      "logs":["test.log"],
      "evidence":{"staleProcesses":0,"fallbacks":1,"conflictingEdits":0,"historicalTestFailures":0}
    }

Use trusted local files up to 8 MiB each. Only profiles are required.
Provider names are claude, codex, antigravity and adapter (ShadiBrain Antigravity).
Tools override PATH for bare names. Explicit paths resolve beside each config.
Use local paths for the current OS. The parser supports simple quoted commands,
PowerShell call operators and Windows Git Bash drive paths. It cannot evaluate shell
expressions, verify executable permissions, or infer overlapping matcher semantics.
Duplicates require identical event, matcher and command. Unsupported means outside
the staged integration's event list. Direct Stop coverage excludes Claude's
SubagentStop, SessionEnd and PreCompact aliases even when they dispatch engine Stop.

Summary input uses sb-engine activation summary JSON with read_only true and
telemetry_status available. Counts cover the engine evidence window only.
Missing provider rows yield null totals. A portable profile may supply an id. Live Antigravity uses the profile directory name.
Only summary.providers[provider].profiles[id].total_events establishes observation.
Positive counts give true, zero gives false, and missing or invalid counts give null.
Provider totals alone leave profile observation unknown. Adapter files prove configuration only.

Evidence values are nonnegative incident counts. Positive log markers override zero.
Live checks the account watcher PID's first field with signal zero. A missing process
indicates a stale PID. PID reuse, process identity and other workers remain unchecked.
Live scans v13-baseline local.log and public.log when present. Portable logs use
the same markers (see doctor.cjs lines 134-144). Historical failures do not establish
current failure. Absent markers leave evidence unknown. Supply verified counts for
other formats. No model requests, repairs, installs or settings writes.
Each nonempty profile ID must be unique within its provider. Duplicate pairs reject the report even without telemetry.

## Optional manifest preflight

Add this field to a portable manifest to request advisory checks.

    "preflight": {
      "task": {"operation":"test","target":"parser/empty"},
      "rows": [{"operation":"test","target":"parser/empty","historicalTestFailures":2}]
    }

Use build, test or edit and an exact nonblank test or artifact identifier.
Supply pre-aggregated nonnegative safe integer counts per operation and target.
A matching row with at least two historicalTestFailures suggests rerun-failing-test.
One staleArtifacts or conflictingEdits event suggests check-freshness or review-conflicts respectively.
Rows never add together. Zero is known. Missing or invalid evidence without a valid match stays in preflight.unknown.
The example returns only rerun-failing-test in preflight.checks. Both other counters remain unknown.
Logs, process age and provider totals supply no scoped evidence. Existing signals and exit codes remain independent.
No checks run automatically. Omit preflight for the original output.

### Optional local test evidence

    "preflight": {
      "task": {"operation":"test","target":"suite::case"},
      "testFiles": [
        {"role":"historical","file":"red.log"},
        {"role":"historical","file":"green.log"},
        {"role":"cached","file":"previous.log"},
        {"role":"current","file":"final.log"}
      ]
    }

Use a trusted manifest directory. Supply up to 16 regular files beside the manifest, each at most 1 MiB.
Use ASCII basenames starting with a letter, digit, underscore or hyphen. Later characters may include dots.
Links, paths, invalid UTF-8 and ambiguous results leave the affected count unknown.
Each file needs exactly one Rust line matching test <target> ... ok or test <target> ... FAILED.
Only test tasks qualify. Targets are limited to 512 characters. No scan or timestamp inference occurs.
Each distinct historical file content contributes at most one failure. Two failures suggest rerun-failing-test.
One distinct cached result and one distinct current result establish staleArtifacts.
Different outcomes count as one stale artifact. Equal outcomes count as zero. File order has no effect.
Matching rows take precedence per counter, including zero and explicitly invalid values.
conflictingEdits still requires a supplied count. Raw results, filenames and digests stay out of the report.
