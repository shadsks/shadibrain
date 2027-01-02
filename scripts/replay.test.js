"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const script = path.join(__dirname, "replay.js");

test("rejects partially numeric run counts before launching anything", () => {
	const result = spawnSync(process.execPath, [script, "--runs", "1x", "--engine", "missing"], {
		encoding: "utf8", env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {},
	});
	assert.equal(result.status, 2);
	assert.match(result.stderr, /Invalid --runs/);
});

const { run } = require("./replay.js");
const executable = process.platform === "win32" ? "sb-engine.exe" : "sb-engine";
const hash = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const task = "synthetic-replay:T1";

function sandbox(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "replay-test-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const engine = path.join(dir, executable);
	const context = path.join(dir, "context.js");
	// Only a file for provenance checks. All engine calls use the injected test double.
	fs.writeFileSync(engine, "test placeholder", { mode: 0o700 });
	fs.writeFileSync(context, "throw Error('unexpected launch')");
	return { dir, engine, context, args: ["--engine", engine, "--context", context, "--runs", "2"] };
}

function response(args) {
	const [command, id, input] = args;
	if (command === "ledger") return { ok: true, id: task };
	if (id === "retrieve") return {
		project: "synthetic-replay", read_only: true, constraints: ["never touch live data"],
		budget: { included_items: 1 }, security: { project_isolation: "strict" },
		items: [{ id: "unified-ledger:" + task, ref: { locator: "ledger:" + task },
			content: "synthetic-replay verify cargo test vs echo" }],
	};
	if (id === "276") return { id: 276, ok: true, real: input.startsWith("cargo"),
		category: input.startsWith("cargo") ? "cargo_test" : "noise" };
	if (id === "472") return { id: 472, ok: !input.includes("it.skip"),
		finding: input.includes("it.skip") ? "TestRelax skip" : null };
	if (id === "372") return { id: 372, ok: !input.startsWith("npm"),
		hint: input.startsWith("npm") ? "PS5ASTFix &&" : null };
	const runtime = "rust-native";
	if (id === "44") {
		const flagged = input === "sk-" + "0123456789abcdefghijklmnopqrstuvwxyzABCD";
		return { id: 44, slug: "dlp", runtime, ok: !flagged, status: flagged ? "violation" : "ok",
			verdict: flagged ? "fail" : "pass", hitCount: Number(flagged),
			hits: flagged ? [{ rule: "openai_or_anthropic_key" }] : [] };
	}
	assert.equal(id, "721");
	const base = { id: 721, slug: "fusion_zero_rework_fortress", runtime };
	const ids = [191, 471, 472, 483, 484];
	if (!input.startsWith("{")) return { ...base, ok: false, complete: false, missing: ids,
		steps: [], status: "missing_input", verdict: "unavailable" };
	const ok = JSON.parse(input).proof.rc === 0;
	return { ...base, ok, complete: true, missing: [], status: ok ? "ok" : "violation",
		verdict: ok ? "pass" : "fail", steps: ids.map(id => ({ id, result: { ok: id !== 483 || ok } })) };
}

function simulate(args, mutate = () => {}) {
	const counts = new Map();
	return run(args, (cmd, argv, options) => {
		const key = JSON.stringify(argv);
		const n = (counts.get(key) || 0) + 1;
		counts.set(key, n);
		const body = { ...response(argv), timestamp: n, elapsed_ms: n };
		const result = { status: 0, stderr: Buffer.from("ü\r\n") };
		if (argv[0] === "ledger") fs.writeFileSync(options.env.SB_DB_PATH, "synthetic seed");
		mutate({ cmd, argv, options, n, body, result });
		result.stdout ??= Buffer.from(JSON.stringify(body) + "\n");
		return result;
	});
}

test("all launches isolate profiles, activation, competing DB overrides and sentinel variables", (t) => {
	const { dir, args } = sandbox(t);
	const names = ["USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME",
		"SHADIBRAIN_HOME", "SHADIBRAIN_DB_PATH", "SB_DB_PATH", "SB_ACTIVATION_PATH", "TMP", "TEMP"];
	const sentinel = path.join(dir, "sentinel");
	fs.writeFileSync(sentinel, "untouched");
	const saved = process.env;
	process.env = { ...saved };
	t.after(() => { process.env = saved; });
	for (const key of [...names, "REPLAY_SENTINEL", "NODE_OPTIONS", "SB_ENGINE_BIN"]) process.env[key] = ["TMP", "TEMP"].includes(key) ? dir : sentinel;
	let root;
	let calls = 0;
	const { report, exitCode } = simulate(args, ({ options }) => {
		root ??= path.dirname(options.cwd);
		const { env } = options;
		for (const name of names) assert.ok(env[name].startsWith(root + path.sep), name);
		for (const name of ["REPLAY_SENTINEL", "NODE_OPTIONS", "SB_ENGINE_BIN"]) assert.equal(env[name], undefined);
		assert.equal(env.SB_DB_PATH, env.SHADIBRAIN_DB_PATH);
		calls++;
	});
	assert.equal(calls, 29);
	assert.equal(fs.existsSync(root), false);
	assert.equal(fs.readFileSync(sentinel, "utf8"), "untouched");
	assert.equal(report.isolation.network_disabled, false);
	assert.equal(exitCode, 0, JSON.stringify(report.summary));
});

test("counts one exact stream pair per input, separates setup, repetitions and bundle overhead", (t) => {
	const { args, engine } = sandbox(t);
	const { report, output } = simulate(args);
	assert.equal(report.engine_sha256, hash(fs.readFileSync(engine)));
	assert.equal(report.engine_mtime, fs.statSync(engine).mtime.toISOString());
	const rows = [...report.fixtures, report.context_probe];
	for (const row of rows) {
		assert.equal(hash(row.raw_inline), row.raw_sha256);
		assert.ok(output.includes(row.raw_inline));
		const records = JSON.parse(row.raw_inline);
		const streams = records.filter((r) => !r.setup && r.run === 1);
		const actual = streams.reduce((n, r) => n + Buffer.byteLength(r.stdout) + Buffer.byteLength(r.stderr), 0);
		assert.equal(row.model_visible_bytes, actual);
		assert.equal(row.compacted_bytes, Buffer.byteLength(JSON.stringify(row.compacted_evidence)));
		assert.equal(row.bytes_saved, actual - row.compacted_bytes);
		assert.equal(row.bundle_bytes, Buffer.byteLength(row.raw_inline));
		assert.equal(row.bundle_bytes, actual + row.bundle_overhead_bytes + row.repeat_bytes + row.setup_bytes);
		assert.equal(row.repeat_bytes, actual);
		assert.equal(row.setup_bytes > 0, row === report.context_probe);
		assert.ok(streams.every((r) => r.stderr === "ü\r\n" && r.stdout.endsWith("\n")));
	}
	assert.ok(report.fixtures.some((r) => r.bytes_saved < 0 && r.reduction_pct < 0));
	for (const key of ["model_visible_bytes", "compacted_bytes", "bytes_saved", "bundle_bytes",
		"bundle_overhead_bytes", "repeat_bytes", "setup_bytes"]) {
		assert.equal(report.summary[key], rows.reduce((total, row) => total + row[key], 0));
	}
});

test("rejects an early error, invalid JSON, or semantic drift despite a successful final repetition", (t) => {
	const { args } = sandbox(t);
	for (const change of [
		({ result }) => { result.status = 7; },
		({ result }) => { result.stdout = Buffer.from("null"); },
		({ result }) => { result.error = new Error("spawn error"); },
		({ body }) => { body.extra = "unexpected change"; },
	]) {
		const { report, exitCode } = simulate(args, (c) => {
			if (c.n === 1 && c.argv[1] === "276") change(c);
		});
		assert.equal(exitCode, 1);
		assert.equal(report.fixtures[0].status, "fail");
		assert.match(report.fixtures[0].failures.join(" "), /run [12]/);
	}
});

test("requires successful ledger seeding and non-empty, stable retrieval", (t) => {
	const { args } = sandbox(t);
	for (const change of [
		({ argv, result }) => { if (argv[0] === "ledger") result.status = 1; },
		({ argv, body }) => { if (argv[0] === "ledger") body.ok = false; },
		({ argv, options }) => { if (argv[0] === "ledger") fs.unlinkSync(options.env.SB_DB_PATH); },
		({ body }) => { if (body.items) body.items = []; },
		({ body }) => { if (body.budget) body.budget.included_items = 0; },
		({ body, n }) => { if (body.items && n === 1) body.items[0].content = "wrong"; },
	]) {
		const { report, exitCode } = simulate(args, change);
		assert.equal(exitCode, 1);
		assert.equal(report.context_probe.status, "fail");
	}
});

test("recognizes catalog, legacy static fusion and declared unavailable as unsupported nonpasses", (t) => {
	const { args } = sandbox(t);
	for (const declared of [true, false]) {
		const { report, exitCode } = simulate(args, ({ body }) => {
			if (![44, 721].includes(body.id)) return;
			for (const key of ["steps", "complete", "missing", "status"]) delete body[key];
			if (declared) Object.assign(body, { ok: false, status: "unavailable", runtime: "unavailable",
				verdict: "unavailable", error: "not executable" });
			else if (body.id === 44) Object.assign(body, { ok: true, runtime: "rust-catalog" });
			else Object.assign(body, { ok: true, runtime: "rust-fusion", verdict: "pass" });
		});
		assert.equal(report.summary.unsupported, 2);
		assert.equal(report.summary.failed, 0);
		assert.equal(exitCode, 1);
	}
});

test("rejects variable error stubs, bad identities and detectors that also flag clean inputs", (t) => {
	const { args } = sandbox(t);
	for (const change of [
		(body, input) => { body.error = "failed: " + input.slice(0, 10); },
		(body) => { body.ok = false; delete body.decision; delete body.verdict; },
		(body) => { if (body.ok) body.slug = "other"; },
		(body) => { if (body.ok) body.ok = false; },
		(body) => { if (body.ok) body.findings = ["still unsafe"]; },
	]) {
		const { report, exitCode } = simulate(args, ({ body, argv }) => {
			if ([44, 721].includes(body.id)) change(body, argv[2]);
		});
		assert.equal(exitCode, 1);
		assert.deepEqual(report.fixtures.slice(-2).map((r) => r.status), ["fail", "fail"]);
	}
});

test("rejects missing, wrong, duplicate and malformed arguments before any child launch", (t) => {
	const { args, dir } = sandbox(t);
	const wrong = path.join(dir, "shadibrain-engine");
	fs.writeFileSync(wrong, "unrelated program", { mode: 0o700 });
	for (const bad of [[], ["--engine", wrong], ["--engine", dir], ["--engine", "--out"],
		[...args, "--engine", wrong], [...args, "--out", ""], [...args, "--out"], [...args, "--unknown"],
		[...args.slice(0, -2), "--runs", "101"], [...args.slice(0, -2), "--runs", "0"],
		[...args.slice(0, 2), "--context", path.join(dir, "missing.js")]]) {
		let launched = false;
		assert.throws(() => run(bad, () => { launched = true; }));
		assert.equal(launched, false);
	}
});

test("on-disk evidence is recoverable and a second invocation cannot replace it", (t) => {
	const { args, dir } = sandbox(t);
	const out = path.join(dir, "new baseline");
	const argv = [...args, "--out", out, "--json"];
	const { output, report } = simulate(argv);
	const file = path.join(out, "baseline-report.json");
	assert.deepEqual(JSON.parse(fs.readFileSync(file)), JSON.parse(output));
	for (const r of [...report.fixtures, report.context_probe]) {
		const bytes = fs.readFileSync(path.join(out, r.raw_artifact));
		assert.equal(bytes.length, r.bundle_bytes);
		assert.equal(hash(bytes), r.raw_sha256);
		assert.equal(r.raw_inline, undefined);
	}
	assert.throws(() => simulate(argv), /EEXIST/);
	assert.deepEqual(JSON.parse(fs.readFileSync(file)), JSON.parse(output));
});

test("real child sees only isolated paths and writes no inherited sentinel", (t) => {
	const { args, dir, context } = sandbox(t);
	const sentinel = path.join(dir, "sentinel.txt");
	fs.writeFileSync(sentinel, "original");
	const keys = ["SB_DB_PATH", "SHADIBRAIN_DB_PATH", "SB_ACTIVATION_PATH", "SHADIBRAIN_HOME",
		"HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "SHADIBRAIN_VAULT"];
	const saved = process.env;
	process.env = { ...saved };
	t.after(() => { process.env = saved; });
	for (const key of [...keys, "REPLAY_SENTINEL", "NODE_OPTIONS"]) process.env[key] = sentinel;
	fs.writeFileSync(context, `
		const fs = require("node:fs"), path = require("node:path");
		const root = path.dirname(process.cwd());
		if (process.env.REPLAY_SENTINEL || process.env.NODE_OPTIONS) process.exit(3);
		for (const key of ${JSON.stringify(keys)}) {
			if (!process.env[key]?.startsWith(root + path.sep)) process.exit(4);
		}
		fs.writeFileSync(process.env.SB_ACTIVATION_PATH, "isolated");
		console.log(JSON.stringify(${JSON.stringify(response([context, "retrieve"]))}));
	`);
	const { exitCode, report } = simulate(args, ({ cmd, argv, options, result }) => {
		if (argv[1] === "retrieve") Object.assign(result, spawnSync(cmd, argv, options));
	});
	assert.equal(exitCode, 0, JSON.stringify(report.context_probe.failures));
	assert.equal(fs.readFileSync(sentinel, "utf8"), "original");
});

test("semantic fingerprints normalize isolated paths, keep decision fields and reject explicit errors", (t) => {
	const { args } = sandbox(t);
	function fingerprint() {
		const { report } = simulate(args, ({ body, options }) => {
			if (body.items) body.items[0].ref.db = options.env.SB_DB_PATH;
		});
		return JSON.parse(report.context_probe.raw_inline)[1].semantic_sha256;
	}
	assert.equal(fingerprint(), fingerprint());
	const { report } = simulate(args, ({ body }) => {
		if (body.id === 276) body.ok = false;
		if (body.id === 44) body.status = "error";
		if (body.id === 721 && body.ok) body.decision = "block";
	});
	assert.equal(report.summary.failed, 3);
});

test("selection matches each recovered stream and excludes setup and repeats", t => {
	const { select, recover } = require("./selection");
	const { args } = sandbox(t);
	const { report } = simulate(args, ({result}) => {
		result.stderr = Buffer.from("diagnostic\n".repeat(200) + "Error: bad\n    at test:3\n");
	});
	for (const row of [...report.fixtures, report.context_probe]) {
		const measured = JSON.parse(row.raw_inline).filter(r => !r.setup && r.run === 1);
		assert.equal(row.selection.raw_bytes, row.model_visible_bytes);
		assert.equal(row.selection.streams.length, measured.length * 2);
		for (const stream of row.selection.streams) {
			const record = measured.find(r => r.case_id === stream.case_id);
			const bytes = Buffer.from(record[stream.stream]);
			const result = select(bytes);
			assert.equal(result.chosen_sha256, stream.chosen_sha256);
			assert.deepEqual(recover(result), bytes);
		}
	}
	assert.equal(report.summary.selection.raw_bytes, report.summary.model_visible_bytes);
	assert.ok(report.summary.selection.chosen_bytes < report.summary.selection.raw_bytes);
});

test("rejects leaked markers, wrong step outcomes and falsely accepted controls", (t) => {
	const { args } = sandbox(t);
	for (const control of [true, false]) {
		const { report, exitCode } = simulate(args, ({ body, argv }) => {
			if (body.id === 44 && control && argv[2].includes("ghp_")) body.hitCount = 1;
			if (body.id === 44 && !control && !body.ok) body.echo = argv[2];
			if (body.id === 721 && control && !body.complete) body.status = "ok";
			if (body.id === 721 && !control && body.complete && !body.ok) body.steps[3].result.ok = true;
		});
		assert.equal(exitCode, 1);
		assert.deepEqual(report.fixtures.slice(-2).map(r => r.status), ["fail", "fail"]);
	}
});
