const test = require("node:test");
const assert = require("node:assert/strict");
const cp = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { EventEmitter } = require("node:events");

function setup(t) {
	const dir = fs.mkdtempSync(path.join(__dirname, "../scanner-"));
	const file = path.join(dir, "sample file.js");
	const bin = path.join(dir, "semgrep");
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	fs.writeFileSync(file, "const x = 1;");
	fs.writeFileSync(bin, "");
	const env = process.env;
	process.env = { ...env, PATH: dir, SHADIBRAIN_BIN_DIR: dir };
	t.after(() => { process.env = env; });
	let result;
	t.mock.method(cp, "spawnSync", () => result);
	t.mock.method(cp, "spawn", () => {
		const child = Object.assign(new EventEmitter(), {
			stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {},
		});
		if (!result.error) queueMicrotask(() => {
			child.stdout.emit("data", result.stdout);
			child.emit("close", result.status);
		});
		return child;
	});
	const { scanTarget } = require("../src/guards/scan");
	const { runSemgrepAsync } = require("../src/guards/lint-gate");
	const scan = () => scanTarget(file, { semgrep: true, astGrep: false });
	return { bin, scan, file, runSemgrepAsync, setResult: (value) => { result = value; } };
}

test("Semgrep scan outcomes", async (t) => {
	const { bin, scan, file, runSemgrepAsync, setResult } = setup(t);
	for (const [name, status, stdout] of [
		["error diagnostic", 0, '{"results":[],"errors":[{"level":"error","message":"PRIVATE"}]}'],
		["invalid diagnostics", 0, '{"results":[],"errors":{}}'],
		["malformed", 0, "{"], ["missing results", 0, "{}"],
		["failed", 2, '{"results":[]}'], ["empty", 0, ""],
		["timeout", null, ""],
	]) {
		await t.test(name, async () => {
			setResult({ status, stdout, error: name === "timeout" ? { code: "ETIMEDOUT" } : undefined });
			const report = scan();
			assert.equal(report.ok, false);
			assert.doesNotMatch(JSON.stringify(report), /PRIVATE/);
			assert.equal(report.findings[0].engine, "semgrep");
			assert.equal(report.errorCount, 1);
			assert.match(report.findings[0].message, /scan incomplete/i);
			const lines = await runSemgrepAsync(file, Date.now() + 300);
			assert.match(lines[0], /scan incomplete/i);
		});
	}
	assert.match((await runSemgrepAsync(file, Date.now()))[0], /timeout/);
	const result = { status: 0, stdout: '{"results":[]}' };
	setResult(result);
	assert.equal(scan().findingCount, 0);
	assert.deepEqual(await runSemgrepAsync(file, Date.now() + 1000), []);
	result.stdout = '{"results":[{"check_id":"example","start":{"line":3},"extra":{"message":"hit"}}]}';
	assert.equal(scan().errorCount, 1);
	assert.deepEqual(await runSemgrepAsync(file, Date.now() + 1000),
		["[semgrep] sample file.js:3: [example] hit"]);
	result.stdout = JSON.stringify({ results: [], errors: [{ level: "warn" }, { level: "warning" }] });
	assert.equal(scan().findingCount, 0);
	result.stdout = JSON.stringify({ results: [{ check_id: "real", start: { line: 7 },
		extra: { message: "first\nsecond" } }] });
	const report = scan();
	assert.equal(report.ok, false);
	const { buildSarifReport } = require("../src/guards/sarif-reporter");
	const [hit] = buildSarifReport(report.findings).runs[0].results;
	assert.equal(hit.level, "error");
	assert.equal(hit.message.text, "first\nsecond");
	assert.equal(hit.locations[0].physicalLocation.region.startLine, 7);
	await checkMixedResults(t, scan, file, runSemgrepAsync, setResult);
	await checkNonzero(t, scan, file, runSemgrepAsync, setResult);
	const stat = fs.statSync;
	const mock = t.mock.method(fs, "statSync", (target, ...args) => {
		if (target === bin) throw Object.assign(new Error("PRIVATE"), { code: "EACCES" });
		return stat(target, ...args);
	});
	assert.match(scan().findings[0].message, /inaccessible/);
	assert.match((await runSemgrepAsync(file, Date.now() + 1000))[0], /inaccessible/);
	mock.mock.restore();
	fs.unlinkSync(bin);
	assert.equal(scan().findingCount, 0);
	assert.deepEqual(await runSemgrepAsync(file, Date.now() + 1000), []);
});

async function checkMixedResults(t, scan, file, runSemgrepAsync, setResult) {
	const hit = { check_id: "valid", start: { line: 4 }, extra: { message: "kept" } };
	for (const [name, invalid, errors] of [
		["scanner error", [], [{ level: "error", message: "PRIVATE" }]],
		["invalid diagnostics", [], {}],
		["array level", [], [{ level: ["warn"] }]],
		["bad line", [{ ...hit, start: { line: "bad" } }]],
		["zero line", [{ ...hit, start: { line: 0 } }]],
		["array ID", [{ ...hit, check_id: ["PRIVATE"] }]],
		["array message", [{ ...hit, extra: { message: ["PRIVATE"] } }]],
		["null result", [null]],
	]) {
		await t.test(name, async () => {
			setResult({ status: 0, stdout: JSON.stringify({ results: [...invalid, hit], errors }) });
			const report = scan();
			assert.equal(report.ok, false);
			assert.equal(report.errorCount, 2);
			assert.deepEqual(report.findings.map((f) => f.ruleId), ["valid", "semgrep-incomplete"]);
			assert.doesNotMatch(JSON.stringify(report), /PRIVATE/);
			const lines = await runSemgrepAsync(file, Date.now() + 1000);
			assert.equal(lines.length, 2);
			assert.equal(lines[0], "[semgrep] sample file.js:4: [valid] kept");
			assert.match(lines[1], /scan incomplete/i);
			assert.doesNotMatch(lines[1], /PRIVATE/);
		});
	}
}

async function checkNonzero(t, scan, file, runSemgrepAsync, setResult) {
	const hit = { check_id: "valid", start: { line: 4 }, extra: { message: "kept" } };
	const errors = [{ level: "error", message: "PRIVATE" }];
	const first = "[semgrep] sample file.js:4: [valid] kept";
	const second = "[semgrep] sample file.js:5: [other] kept";
	const failure = "[semgrep] sample file.js:1: [semgrep-incomplete] Scan incomplete: execution failed";
	for (const [name, stdout, expected = []] of [
		["valid", JSON.stringify({ results: [hit] }), [first]],
		["error with hit", JSON.stringify({ results: [hit], errors }), [first]],
		["mixed", JSON.stringify({ results: [hit, null, { check_id: "PRIVATE" },
			{ ...hit, check_id: "other", start: { line: 5 } }], errors }), [first, second]],
		["empty results", '{"results":[]}'], ["empty output", ""],
		["invalid JSON", "PRIVATE"], ["invalid results", '{"results":"PRIVATE"}'],
	]) {
		setResult({ status: 2, stdout });
		await t.test(name + " sync", () => {
			const report = scan();
			assert.equal(report.ok, false);
			assert.equal(report.errorCount, expected.length + 1);
			assert.deepEqual(report.findings.map((f) =>
				`[semgrep] sample file.js:${f.line}: [${f.ruleId}] ${f.message}`), [...expected, failure]);
			assert.doesNotMatch(JSON.stringify(report), /PRIVATE/);
		});
		await t.test(name + " async", async () => {
			assert.deepEqual(await runSemgrepAsync(file, Date.now() + 1000), [...expected, failure]);
		});
	}
}
