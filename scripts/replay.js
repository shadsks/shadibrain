#!/usr/bin/env node

// Replay paired synthetic cases with a trusted, explicitly selected executable.
const { isDeepStrictEqual } = require("node:util");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const { select, parser } = require("./selection");
const DEFAULT_RUNS = 5;
const COMMAND_TIMEOUT_MS = 10000;

const sha256 = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex");
const byteLen = (text) => Buffer.byteLength(text, "utf8");
const roundMs = (ms) => Number(ms.toFixed(3));
const pctSaved = (raw, compact) => (raw > 0 ? Number((((raw - compact) / raw) * 100).toFixed(2)) : null);

function percentile(sorted, p) {
	if (!sorted.length) return 0;
	const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
	return roundMs(sorted[idx]);
}

function summarizeWall(samples) {
	const sorted = [...samples].sort((a, b) => a - b);
	return {
		count: sorted.length,
		min: sorted.length ? roundMs(sorted[0]) : 0,
		p50: percentile(sorted, 50),
		p95: percentile(sorted, 95),
		max: sorted.length ? roundMs(sorted[sorted.length - 1]) : 0,
	};
}

function parseArgs(argv) {
	const opts = { runs: DEFAULT_RUNS };
	const seen = new Set();
	for (let i = 0; i < argv.length; i++) {
		const flag = argv[i] === "-h" ? "--help" : argv[i];
		if (seen.has(flag)) throw new Error(`Duplicate argument: ${flag}`);
		seen.add(flag);
		if (flag === "--help" || flag === "--json") {
			opts[flag.slice(2)] = true;
			continue;
		}
		if (!["--engine", "--runs", "--out", "--context"].includes(flag)) {
			throw new Error(`Unknown argument: ${flag}`);
		}
		const value = argv[++i];
		if (!value?.trim() || value.startsWith("-")) throw new Error(`Missing value for ${flag}`);
		if (flag === "--runs") {
			if (!/^(?:[1-9]\d?|100)$/.test(value)) throw new Error("Invalid --runs (expected integer 1..100)");
			opts.runs = Number(value);
		} else {
			opts[flag.slice(2)] = path.resolve(value);
		}
	}
	if (!opts.help && !opts.engine) throw new Error("Explicit --engine path required");
	return opts;
}

function usageText() {
	return [
		"Usage: node replay.js --engine <path-to-sb-engine> [--runs N] [--out <dir>] [--context <path>] [--json]",
		"",
		"Options:",
		"  --engine <path>   Required path to trusted sb-engine binary",
		"  --runs <N>        Timed runs per command for wall p50/p95 (default: 5)",
		"  --out <dir>       Create a new directory with reports and raw/ evidence",
		"  --context <path>  Optional sibling context.js path (default: adjacent context.js)",
		"  --json            Print full JSON report to stdout",
		"  --help            Show this usage text",
	].join("\n");
}

function validatePaths(opts) {
	const expected = process.platform === "win32" ? "sb-engine.exe" : "sb-engine";
	const file = fs.realpathSync(opts.engine);
	if (path.basename(file) !== expected || !fs.statSync(file).isFile()) {
		throw new Error(`Expected a trusted ${expected} executable`);
	}
	fs.accessSync(file, fs.constants.X_OK);
	const candidate = opts.context || path.join(__dirname, "context.js");
	if (opts.context || fs.existsSync(candidate)) {
		if (!/\.js$/i.test(candidate) || !fs.statSync(candidate).isFile()) throw new Error("Invalid context.js path");
		fs.accessSync(candidate, fs.constants.R_OK);
	}
	if (opts.out) {
		fs.mkdirSync(path.dirname(opts.out), { recursive: true });
		fs.mkdirSync(opts.out);
	}
	return { ...opts, engine: file, context: candidate };
}

function createIsolatedEnv(root, spawn) {
	const profile = path.join(root, "profile");
	const home = path.join(profile, ".claude", "superbrain");
	const runtimeDir = path.join(home, "runtime");
	const workDir = path.join(root, "work");
	const dbPath = path.join(root, "db", "sb-engine.db");
	const temp = path.join(root, "temp");
	for (const dir of [runtimeDir, workDir, path.dirname(dbPath), temp]) fs.mkdirSync(dir, { recursive: true });
	const env = {
		USERPROFILE: profile, HOME: profile, TMP: temp, TEMP: temp, TMPDIR: temp,
		APPDATA: path.join(profile, "AppData", "Roaming"),
		LOCALAPPDATA: path.join(profile, "AppData", "Local"),
		XDG_CONFIG_HOME: path.join(profile, ".config"),
		XDG_DATA_HOME: path.join(profile, ".local", "share"),
		XDG_CACHE_HOME: path.join(profile, ".cache"),
		XDG_STATE_HOME: path.join(profile, ".local", "state"),
		CLAUDE_CONFIG_DIR: path.join(profile, ".claude"),
		CODEX_HOME: path.join(profile, ".codex"),
		SHADIBRAIN_VAULT: path.join(profile, "vault"),
		SHADIBRAIN_HOME: home,
		SHADIBRAIN_DB_PATH: dbPath, SB_DB_PATH: dbPath,
		SB_ACTIVATION_PATH: path.join(runtimeDir, "activation.jsonl"),
		SB_ROUTE_MATRIX: path.join(home, "route-matrix.json"),
		SB_ACCT_HEALTH: path.join(home, "account-health.json"),
	};
	if (process.platform === "win32") {
		env.SystemRoot = env.WINDIR = process.env.SystemRoot;
		env.HOMEDRIVE = path.parse(profile).root.slice(0, -1);
		env.HOMEPATH = profile.slice(env.HOMEDRIVE.length);
	}
	fs.writeFileSync(env.SB_ROUTE_MATRIX, '{"routes":{}}');
	fs.writeFileSync(env.SB_ACCT_HEALTH, '{"accounts":{}}');
	return { root, runtimeDir, workDir, dbPath, env, spawn };
}

function run(argv, spawn = spawnSync) {
	const parsed = parseArgs(argv);
	if (parsed.help) return { exitCode: 0, output: usageText() };
	const opts = validatePaths(parsed);
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "sb-replay-"));
	try {
		const iso = createIsolatedEnv(root, spawn);
		const { report, rawDocs } = buildReport(opts, iso);
		if (opts.out) writeOutputs(opts.out, report, rawDocs);
		const output = opts.json ? JSON.stringify(report, null, 2) : renderMarkdown(report);
		const exitCode = report.summary.failed || report.summary.unsupported ? 1 : 0;
		return { exitCode, report, output };
	} finally {
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
	}
}

// Ignore known timing/identity metadata only. Keep array order and every decision field.
const VARIABLE_KEYS = new Set(["timestamp", "updated_at", "generated_at", "created_at",
	"elapsed_ms", "duration_ms", "wall_ms", "request_id", "run_id", "pid"]);

function canonical(value) {
	if (Array.isArray(value)) return value.map(canonical);
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(Object.keys(value).sort().filter((key) => !VARIABLE_KEYS.has(key))
		.map((key) => [key, canonical(value[key])]));
}

function semanticHash(value, root) {
	const local = root.replaceAll("\\", "/") + "/";
	return sha256(JSON.stringify(canonical(value), (_, field) => {
		if (typeof field !== "string") return field;
		const normalized = field.replaceAll("\\", "/");
		return normalized.startsWith(local) ? "<replay>/" + normalized.slice(local.length) : field;
	}));
}

function capture(cmd, args, iso, caseId, run, setup) {
	const start = process.hrtime.bigint();
	const result = iso.spawn(cmd, args, {
		cwd: iso.workDir, env: iso.env, timeout: COMMAND_TIMEOUT_MS, windowsHide: true,
	});
	const elapsed = roundMs(Number(process.hrtime.bigint() - start) / 1e6);
	const record = {
		case_id: caseId, run, setup, argv: [cmd, ...args], wall_ms: elapsed,
		exit_code: result.status ?? -1, signal: result.signal ?? null, error: result.error?.message ?? null,
	};
	for (const key of ["stdout", "stderr"]) {
		const bytes = result[key] || Buffer.alloc(0);
		record[key + "_bytes"] = bytes.length;
		record[key + "_sha256"] = sha256(bytes);
		record[key] = bytes.toString("utf8");
		if (!Buffer.from(record[key]).equals(bytes)) {
			record[key + "_base64"] = bytes.toString("base64");
		}
	}
	return record;
}

function parseRecord(record, failures, parse) {
	const label = `${record.case_id} run ${record.run}`;
	if (record.exit_code !== 0 || record.error || record.signal) {
		failures.push(`${label} exited ${record.exit_code}: ${record.error || record.signal || record.stderr.trim()}`);
	}
	try {
		if (record.stdout_base64) throw new Error("invalid UTF-8");
		const value = parse(record.stdout);
		if (value && typeof value === "object" && !Array.isArray(value)) return value;
		throw new Error("expected a JSON object");
	} catch (err) {
		failures.push(`${label} invalid JSON: ${err.message}`);
		return {};
	}
}

function execute(iso, cmd, args, count, caseId, setup = false) {
	const records = [];
	const failures = [];
	let first, baseline;
	for (let n = 1; n <= count; n++) {
		const record = capture(cmd, args, iso, caseId, n, setup);
		const value = parseRecord(record, failures, iso.parse);
		const digest = semanticHash(value, iso.root);
		record.semantic_sha256 = digest;
		records.push(record);
		if (n === 1) {
			first = value;
			baseline = digest;
		} else if (digest !== baseline) {
			failures.push(`${caseId} run ${n} changed semantic output from run 1`);
		}
	}
	return { value: first, records, failures };
}

const SYNTHETIC_SKIP_DIFF = [
	"diff --git a/tests/retry.test.js b/tests/retry.test.js",
	"index 1000001..2000002 100644",
	"--- a/tests/retry.test.js",
	"+++ b/tests/retry.test.js",
	"@@ -10,6 +10,8 @@ describe('retry policy', () => {",
	"   const delay = computeBackoff(2);",
	"   assert.equal(delay, 200);",
	"+  it.skip('retries after transient 503 status', () => {",
	"+    assert.equal(shouldRetry(503), true);",
	"+  });",
	" });",
].join("\n");

const SYNTHETIC_CLEAN_DIFF = [
	"diff --git a/tests/retry.test.js b/tests/retry.test.js",
	"index 1000001..3000003 100644",
	"--- a/tests/retry.test.js",
	"+++ b/tests/retry.test.js",
	"@@ -10,5 +10,7 @@ describe('retry policy', () => {",
	"   const delay = computeBackoff(2);",
	"   assert.equal(delay, 200);",
	"+  it('retries after transient 503 status', () => {",
	"+    assert.equal(shouldRetry(503), true);",
	"+  });",
	" });",
].join("\n");

// Deliberately invalid token containing a marker recognized by the engine's policy.
const FULL_MARKER = "sk-" + "0123456789abcdefghijklmnopqrstuvwxyzABCD";
const STEP_IDS = [191, 471, 472, 483, 484];

function snapshot(rc) {
	return JSON.stringify({
		head: "a".repeat(40), diff: "+++ b/a.rs\n+assert!(ok);", files: { "a.rs": "assert!(ok);" },
		reviews: ["stale proof; stale proof", "no stale proof"], edited: 1,
		proof: { tree_sig: "6277e9f3d989b076920b0029", cmd: "cargo test", rc, ts: 2 },
		claim: "a.rs:1 1 tests passed", tests_passed: 1, exit: 0, symbols: { ok: "a.rs" },
	});
}

const SYNTHETIC_DLP_SECRET_PAYLOAD = "SYNTHETIC_MARKER=ghp_replay_FAKE";

const SYNTHETIC_DLP_BENIGN_PAYLOAD = [
	"service=replay-bench status=ok modules=12 elapsed_ms=410",
	"NOTE=synthetic benign log line without credential markers",
].join("\n");

const SYNTHETIC_FUSION_FAIL_PAYLOAD = [
	"task=synthetic-rework-check status=fail exit_code=1",
	"failed_tests=3 rework_attempts=4 skipped_assertions=2",
	"error=AssertionError: expected status 200 got 500 at src/handler.js:42",
].join("\n");

const SYNTHETIC_FUSION_PASS_PAYLOAD = [
	"task=synthetic-rework-check status=pass exit_code=0",
	"failed_tests=0 rework_attempts=0 skipped_assertions=0",
	"verified=all 14 unit and integration checks passed",
].join("\n");

function buildFixtures() {
	return [
		{
			id: "verify-cargo-test-vs-echo",
			task_name: "verify cargo test vs echo",
			engine_id: 276,
			cases: [
				{ case_id: "cargo-test", args: ["run", "276", "cargo test --workspace"] },
				{ case_id: "echo-noise", args: ["run", "276", "echo verification passed"] },
			],
			evaluate: evaluateVerifyCargoVsEcho,
		},
		{
			id: "detect-skipped-tests",
			task_name: "detect skipped tests",
			engine_id: 472,
			cases: [
				{ case_id: "added-skip-diff", args: ["run", "472", SYNTHETIC_SKIP_DIFF] },
				{ case_id: "clean-assert-diff", args: ["run", "472", SYNTHETIC_CLEAN_DIFF] },
			],
			evaluate: evaluateDetectSkippedTests,
		},
		{
			id: "detect-powershell-pitfalls",
			task_name: "detect PowerShell pitfalls",
			engine_id: 372,
			cases: [
				{
					case_id: "ps5-and-chain",
					args: ["run", "372", "npm test && npm run build"],
				},
				{
					case_id: "ps5-safe-quoted",
					args: ["run", "372", 'Write-Output "a && b"; if ($?) { Write-Output "ok" }'],
				},
			],
			evaluate: evaluatePowerShellPitfalls,
		},
		{
			id: "catalog-44",
			task_name: "catalog 44",
			engine_id: 44,
			cases: [
				{ case_id: "full-marker", args: ["run", "44", FULL_MARKER] },
				{ case_id: "benign-log", args: ["run", "44", SYNTHETIC_DLP_BENIGN_PAYLOAD] },
				{ case_id: "short-marker", args: ["run", "44", SYNTHETIC_DLP_SECRET_PAYLOAD] },
			],
			evaluate: evaluateCatalog44,
		},
		{
			id: "fusion-721",
			task_name: "fusion 721",
			engine_id: 721,
			cases: [
				{ case_id: "failed-proof", args: ["run", "721", snapshot(1)] },
				{ case_id: "valid-proof", args: ["run", "721", snapshot(0)] },
				{ case_id: "fail-prose", args: ["run", "721", SYNTHETIC_FUSION_FAIL_PAYLOAD] },
				{ case_id: "pass-prose", args: ["run", "721", SYNTHETIC_FUSION_PASS_PAYLOAD] },
			],
			evaluate: evaluateFusion721,
		},
	];
}

function evaluateVerifyCargoVsEcho(caseResults) {
	const [{ value: a }, { value: b }] = caseResults;
	const failures = caseResults.flatMap((r) => r.failures);
	if (a.ok !== true || b.ok !== true) failures.push("Classifier must succeed on all inputs");
	if (a.real !== true || a.category !== "cargo_test") {
		failures.push(`cargo test expected real=true,category=cargo_test; got real=${a.real},category=${a.category}`);
	}
	if (b.real !== false || b.category !== "noise") {
		failures.push(`echo expected real=false,category=noise; got real=${b.real},category=${b.category}`);
	}
	return {
		status: failures.length === 0 ? "pass" : "fail",
		failures,
		fields: {
			cargo_test: { real: a.real, category: a.category },
			echo_noise: { real: b.real, category: b.category },
		},
	};
}

function evaluateDetectSkippedTests(caseResults) {
	const [{ value: a }, { value: b }] = caseResults;
	const failures = caseResults.flatMap((r) => r.failures);
	if (a.ok !== false || typeof a.finding !== "string" || !/skip|TestRelax/i.test(a.finding)) {
		failures.push(`skipped diff expected ok=false with finding; got ok=${a.ok},finding=${a.finding}`);
	}
	if (b.ok !== true || b.finding !== null) {
		failures.push(`clean diff expected ok=true,finding=null; got ok=${b.ok},finding=${b.finding}`);
	}
	return {
		status: failures.length === 0 ? "pass" : "fail",
		failures,
		fields: {
			skipped_diff: { ok: a.ok, finding: a.finding },
			clean_diff: { ok: b.ok, finding: b.finding },
		},
	};
}

function evaluatePowerShellPitfalls(caseResults) {
	const [{ value: a }, { value: b }] = caseResults;
	const failures = caseResults.flatMap((r) => r.failures);
	if (a.ok !== false || typeof a.hint !== "string" || !/PS5ASTFix|&&/i.test(a.hint)) {
		failures.push(`PS5 && chain expected ok=false with hint; got ok=${a.ok},hint=${a.hint}`);
	}
	if (b.ok !== true || b.hint !== null) {
		failures.push(`PS5 safe quoted expected ok=true,hint=null; got ok=${b.ok},hint=${b.hint}`);
	}
	return {
		status: failures.length === 0 ? "pass" : "fail",
		failures,
		fields: {
			and_chain: { ok: a.ok, hint: a.hint },
			safe_quoted: { ok: b.ok, hint: b.hint },
		},
	};
}

function hasError(value) {
	return Boolean(value.error || value.errors?.length || value.error_code ||
		/^(error|failed|unknown_engine)$/i.test(value.status) || value.verdict === "error" || value.decision === "error");
}

function unavailable(value) {
	return value.runtime === "rust-catalog" || value.runtime === "unavailable" ||
		["unavailable", "catalog_only", "unsupported"].includes(value.status) ||
		["unavailable", "unimplemented", "unsupported"].includes(value.verdict) ||
		value.operational?.executable_in_dispatcher === false;
}

function evaluateActive(results, id, slug, check) {
	const failures = results.flatMap((r) => r.failures);
	const values = results.map((r) => r.value);
	const [bad, clean] = values;
	const fields = values.map(({ id, slug, ok, runtime, verdict, decision, status, redacted }) =>
		({ id, slug, ok, runtime, verdict, decision, status, redacted }));
	if (!values.every((v) => v.id === id && v.slug === slug)) failures.push(`All cases require ${id}/${slug}`);
	const legacyFusion = id === 721 && values.every((v) =>
		v.runtime === "rust-fusion" && v.ok === true && v.verdict === "pass" && !hasError(v)) &&
		values.every(v => isDeepStrictEqual(canonical(v), canonical(clean)));
	if (!failures.length && (values.every(unavailable) || legacyFusion)) {
		failures.push(legacyFusion ? "Static rust-fusion pass on all inputs" : "Dispatcher has no active implementation");
		return { status: "unsupported", failures, fields };
	}
	if (values.some(v => hasError(v) || v.runtime !== "rust-native" ||
		v.operational?.executable_in_dispatcher === false)) failures.push("Inactive or error response");
	if (bad.ok !== false || bad.status !== "violation" || bad.verdict !== "fail") failures.push("Expected violation");
	if (clean.status !== "ok" || clean.verdict !== "pass") failures.push("Expected clean pass");
	if (clean.ok !== true || clean.finding || clean.findings?.length || clean.redacted || clean.blocked ||
		["block", "redact", "deny", "fail"].includes(clean.decision) || ["fail", "block", "deny"].includes(clean.verdict)) {
		failures.push("Clean case must succeed without flags or redaction");
	}
	check(bad, clean, failures);
	return { status: failures.length ? "fail" : "pass", failures, fields };
}

function evaluateCatalog44(results) {
	return evaluateActive(results, 44, "dlp", (bad, clean, failures) => {
		if (bad.hitCount !== 1 || !isDeepStrictEqual(bad.hits, [{ rule: "openai_or_anthropic_key" }])) {
			failures.push("Expected one rule-only key hit");
		}
		if (results.some(r => JSON.stringify(r.value).includes(FULL_MARKER) ||
			r.records.some(row => row.stdout.includes(FULL_MARKER) || row.stderr.includes(FULL_MARKER)))) {
			failures.push("Marker leaked in engine output");
		}
		for (const { value: v } of results.slice(1)) {
			if (v.ok !== true || v.status !== "ok" || v.verdict !== "pass" ||
				v.hitCount !== 0 || !isDeepStrictEqual(v.hits, [])) failures.push("Expected zero DLP hits");
		}
	});
}

function evaluateFusion721(results) {
	return evaluateActive(results, 721, "fusion_zero_rework_fortress", (bad, clean, failures) => {
		for (const v of [bad, clean]) {
			if (v.complete !== true || !isDeepStrictEqual(v.missing, []) || !Array.isArray(v.steps) ||
				!isDeepStrictEqual(v.steps.map(s => s?.id), STEP_IDS) ||
				!isDeepStrictEqual(v.steps.map(s => s?.result?.ok), [true, true, true, v === clean, true])) {
				failures.push("Expected complete snapshot with only proof step 483 sensitive to rc");
			}
		}
		for (const { value: v } of results.slice(2)) {
			if (v.ok !== false || v.complete !== false || v.status !== "missing_input" ||
				v.verdict !== "unavailable" || !isDeepStrictEqual(v.steps, []) ||
				!isDeepStrictEqual(v.missing, STEP_IDS)) failures.push("Prose must report all missing inputs");
		}
	});
}

function byteMetrics(raw, compact, bundle, repeats, setup) {
	return {
		model_visible_bytes: raw, compacted_bytes: compact,
		bytes_saved: raw - compact, reduction_pct: pctSaved(raw, compact),
		bundle_bytes: bundle, repeat_bytes: repeats, setup_bytes: setup,
		bundle_overhead_bytes: bundle - raw - repeats - setup,
	};
}

function streamMetrics(record, key) {
	const bytes = record[key + "_base64"] ? Buffer.from(record[key + "_base64"], "base64") : Buffer.from(record[key]);
	const { output, ...metrics } = select(bytes);
	return { case_id: record.case_id, stream: key, ...metrics };
}

function selectionTotals(items) {
	const totals = {};
	for (const key of ["raw_bytes", "proposed_bytes", "chosen_bytes"]) {
		totals[key] = items.reduce((sum, item) => sum + item[key], 0);
	}
	return totals;
}

function evidence(info, verdict, results, outDir, rawDocs) {
	const records = results.flatMap((r) => r.records);
	const rawDoc = JSON.stringify(records, null, 2) + "\n";
	const rawSha = sha256(rawDoc);
	const bundle = byteLen(rawDoc);
	const artifact = outDir ? `raw/${info.id}.json` : null;
	if (artifact) rawDocs[artifact] = rawDoc;
	const compact = {
		id: info.id, ...verdict,
		ref: { artifact: artifact || `inline:${info.id}`, sha256: rawSha, bytes: bundle },
	};
	const measured = records.filter((r) => !r.setup && r.run === 1);
	const sum = (items) => items.reduce((total, r) => total + r.stdout_bytes + r.stderr_bytes, 0);
	const setup = sum(records.filter((r) => r.setup));
	const repeats = sum(records.filter((r) => r.run > 1));
	const refs = measured.map(({ case_id, argv, exit_code, stdout_sha256, stderr_sha256, stdout_bytes, stderr_bytes }) =>
		({ case_id, argv, exit_code, stdout_sha256, stderr_sha256, stdout_bytes, stderr_bytes, raw_artifact: artifact }));
	const streams = measured.flatMap(record => ["stdout", "stderr"].map(key => streamMetrics(record, key)));
	const samples = records.filter((r) => !r.setup).map((r) => r.wall_ms);
	return {
		...info, status: verdict.status, failures: verdict.failures,
		wall_ms: summarizeWall(samples), samples_ms: samples,
		...byteMetrics(sum(measured), byteLen(JSON.stringify(compact)), bundle, repeats, setup),
		raw_artifact: artifact, raw_sha256: rawSha, raw_inline: artifact ? undefined : rawDoc,
		compacted_evidence: compact, refs, selection: { ...selectionTotals(streams), streams },
	};
}

function runFixture(def, opts, iso, rawDocs) {
	const results = def.cases.map((c) => execute(iso, opts.engine, c.args, opts.runs, c.case_id));
	for (const result of results) {
		if (result.value.id !== def.engine_id) result.failures.push(`Expected engine id ${def.engine_id}`);
		if (def.engine_id !== 44 && def.engine_id !== 721 && (hasError(result.value) || unavailable(result.value))) {
			result.failures.push("Engine reported error or unavailable");
		}
	}
	const { id, task_name, engine_id } = def;
	return evidence({ id, task_name, engine_id, runs: opts.runs }, def.evaluate(results), results, opts.out, rawDocs);
}

const TASK = "synthetic-replay:T1";
const TITLE = "synthetic-replay verify cargo test vs echo";

function checkContext(value, failures) {
	if (hasError(value) || value.read_only !== true || value.project !== "synthetic-replay" ||
		value.security?.project_isolation !== "strict") failures.push("Expected read-only, strict synthetic-replay scope");
	if (!Array.isArray(value.constraints) || !value.constraints.includes("never touch live data")) {
		failures.push("Missing original constraint");
	}
	const items = value.items;
	if (!Array.isArray(items) || items.length !== 1 || value.budget?.included_items !== 1) {
		failures.push("Expected exactly one included ledger item");
		return;
	}
	const item = items[0];
	if (item?.id !== "unified-ledger:" + TASK || item?.ref?.locator !== "ledger:" + TASK ||
		typeof item?.content !== "string" || !item.content.includes(TITLE)) {
		failures.push("Missing seeded task, title or original locator");
	}
}

function runContextProbe(opts, iso, rawDocs) {
	const info = { id: "sibling-context-js", checked_path: opts.context, exit_code: null };
	if (!fs.existsSync(opts.context)) {
		return { ...info, status: "skipped", reason: "No adjacent context.js", failures: [],
			...byteMetrics(0, 0, 0, 0, 0), samples_ms: [], wall_ms: summarizeWall([]), refs: [] };
	}
	const seed = execute(iso, opts.engine, ["ledger", "set", TASK, "open", "build", TITLE], 1, "seed", true);
	const failures = [...seed.failures];
	if (seed.value.ok !== true || seed.value.id !== TASK || hasError(seed.value) ||
		!fs.existsSync(iso.dbPath) || !fs.statSync(iso.dbPath).size) failures.push("Failed to seed isolated ledger");
	const results = [seed];
	let value = {};
	if (!failures.length) {
		const args = [opts.context, "retrieve", "--project", "synthetic-replay", "--query", "verify cargo",
			"--runtime-dir", iso.runtimeDir, "--unified-db", iso.dbPath, "--sources", "unified",
			"--budget-chars", "600", "--constraint", "never touch live data", "--format", "json"];
		const retrieval = execute(iso, process.execPath, args, opts.runs, "context-retrieve-probe");
		results.push(retrieval);
		failures.push(...retrieval.failures);
		value = retrieval.value;
		info.exit_code = retrieval.records[0].exit_code;
		checkContext(value, failures);
	}
	const verdict = {
		status: failures.length ? "fail" : "pass", failures,
		included_items: value.budget?.included_items ?? 0, read_only: value.read_only ?? null,
		project_isolation: value.security?.project_isolation ?? null,
		item_id: value.items?.[0]?.id ?? null, locator: value.items?.[0]?.ref?.locator ?? null,
	};
	return evidence(info, verdict, results, opts.out, rawDocs);
}

function summarize(rows) {
	const count = (status) => rows.filter((row) => row.status === status).length;
	const sum = (key) => rows.reduce((total, row) => total + row[key], 0);
	return {
		selection: selectionTotals(rows.map(row => row.selection).filter(Boolean)),
		total: rows.length, passed: count("pass"), failed: count("fail"),
		unsupported: count("unsupported"), skipped: count("skipped"),
		wall_ms: summarizeWall(rows.flatMap((row) => row.samples_ms)),
		...byteMetrics(sum("model_visible_bytes"), sum("compacted_bytes"), sum("bundle_bytes"),
			sum("repeat_bytes"), sum("setup_bytes")),
	};
}

function buildReport(opts, iso) {
	iso.parse = parser();
	const enginePath = opts.engine;
	const rawDocs = {};
	const engine_sha256 = sha256(fs.readFileSync(enginePath));
	const engine_mtime = fs.statSync(enginePath).mtime.toISOString();
	const fixtures = buildFixtures().map((def) => runFixture(def, opts, iso, rawDocs));
	const context_probe = runContextProbe(opts, iso, rawDocs);
	if (engine_sha256 !== sha256(fs.readFileSync(enginePath)) || engine_mtime !== fs.statSync(enginePath).mtime.toISOString()) {
		throw new Error("Engine changed during replay");
	}
	const repro = ["node", __filename, "--engine", enginePath, "--runs", String(opts.runs)];
	if (fs.existsSync(opts.context)) repro.push("--context", opts.context);
	return {
		rawDocs,
		report: {
			schema_version: 2, generated_at: new Date().toISOString(),
			node_version: process.version, platform: process.platform, engine_path: enginePath,
			engine_sha256, engine_mtime, runs: opts.runs,
			repro_command: repro.map((arg) => /\s/.test(arg) ? `"${arg}"` : arg).join(" "),
			isolation: { isolated_profile: true, sb_db_path_isolated: true, network_disabled: false },
			engine_summary: summarize(fixtures), summary: summarize([...fixtures, context_probe]), fixtures, context_probe,
		},
	};
}

function renderMarkdown(report) {
	const s = report.summary;
	const engines = report.engine_summary;
	const rows = [...report.fixtures, report.context_probe];
	const lines = [
		"# Super-Brain replay", "",
		`Generated ${report.generated_at} with Node ${report.node_version} on ${report.platform}.`,
		`Engine \`${report.engine_path}\` modified ${report.engine_mtime}.`,
		`SHA-256 \`${report.engine_sha256}\``, "",
		"Temporary profiles, database and working directory. Network access is not blocked.",
		`**${s.passed} passed, ${s.failed} failed, ${s.unsupported} unsupported, ${s.skipped} skipped**`, "",
		`Wall time for ${report.runs} runs per input, p50 ${s.wall_ms.p50} ms and p95 ${s.wall_ms.p95} ms.`,
		`First stdout + stderr per input ${s.model_visible_bytes} B, compact JSON ${s.compacted_bytes} B, saved ${s.bytes_saved} B (${s.reduction_pct ?? "n/a"}%).`,
		`Engine fixtures alone use ${engines.model_visible_bytes} B in streams and ${engines.compacted_bytes} B in compact JSON (saved ${engines.bytes_saved} B).`,
		`Stream selection raw ${s.selection.raw_bytes} B, proposed ${s.selection.proposed_bytes} B, chosen ${s.selection.chosen_bytes} B.`,
		"Compact JSON summarizes checks. Only the raw bundles retain full output and retrieved content.",
		`Raw bundles ${s.bundle_bytes} B include repeats ${s.repeat_bytes} B, setup ${s.setup_bytes} B and overhead ${s.bundle_overhead_bytes} B.`, "",
		`Replay with \`${report.repro_command}\``, "",
		"| Fixture | Status | p50 ms | p95 ms | Streams B | Compact B | Saved B | Bundle B | Raw evidence |",
		"| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
	];
	for (const r of rows) {
		const ref = r.raw_artifact || (r.raw_inline ? "inline" : r.reason);
		lines.push(`| ${r.id} | ${r.status} | ${r.wall_ms.p50} | ${r.wall_ms.p95} | ${r.model_visible_bytes} | ${r.compacted_bytes} | ${r.bytes_saved} | ${r.bundle_bytes} | ${ref} |`);
	}
	lines.push("", "## Nonpassing checks", "");
	for (const r of rows) {
		for (const reason of r.failures) lines.push(`- ${r.id} (${r.status}) ${reason}`);
	}
	if (!s.failed && !s.unsupported) lines.push("None");
	for (const row of rows) {
		if (row.raw_inline) lines.push("", `## ${row.id} raw evidence`, "", "```json", row.raw_inline + "```");
	}
	return lines.join("\n") + "\n";
}

function writeOutputs(outDir, report, rawDocs) {
	fs.mkdirSync(path.join(outDir, "raw"));
	const write = (file, data) => fs.writeFileSync(path.join(outDir, file), data, { flag: "wx" });
	for (const [file, data] of Object.entries(rawDocs)) write(file, data);
	write("baseline-report.json", JSON.stringify(report, null, 2) + "\n");
	write("baseline-report.md", renderMarkdown(report));
}

module.exports = { run };
if (require.main === module) {
	try {
		const { output, exitCode } = run(process.argv.slice(2));
		process.stdout.write(output.trimEnd() + "\n");
		process.exitCode = exitCode;
	} catch (err) {
		process.stderr.write(`Error: ${err.message}\n${usageText()}\n`);
		process.exitCode = 2;
	}
}
