const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { measure } = require("../src/core/budget");
const { runDoctor, runDoctorAsync } = require("../src/core/doctor");

test("in-process budget.measure matches subprocess hook measurement", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-budget-fast-"));
	try {
		const inProc = measure({ claudeDir: tmp });
		const subProc = measure({ claudeDir: tmp, subprocessHooks: true });
		assert.equal(inProc.hookRouterChars, subProc.hookRouterChars);
		assert.equal(inProc.hookLedgerChars, subProc.hookLedgerChars);
		assert.equal(inProc.alwaysLoadedChars, subProc.alwaysLoadedChars);
		assert.equal(inProc.sessionStartTotalChars, subProc.sessionStartTotalChars);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("runDoctorAsync produces equivalent checks to runDoctor with parallel probes", async () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-doc-async-"));
	try {
		const syncRep = runDoctor({ claudeDir: tmp });
		const asyncRep = await runDoctorAsync({ claudeDir: tmp });
		assert.equal(asyncRep.ok, syncRep.ok);
		assert.equal(asyncRep.cache.stable, true);
		assert.equal(asyncRep.cache.chars, syncRep.cache.chars);
		assert.equal(
			asyncRep.budget.alwaysLoadedChars,
			syncRep.budget.alwaysLoadedChars,
		);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});
