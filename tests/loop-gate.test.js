const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const {
	observeTool,
	normalizeError,
	stateFile,
} = require("../src/guards/loop-gate");

const LOOP_GATE_SCRIPT = path.join(__dirname, "..", "src", "guards", "loop-gate.js");

test("in-process loop-gate warns at 3x, blocks at 4x, and resets on passing test command", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-loop-gate-"));
	const prevHome = process.env.SHADIBRAIN_HOME;
	process.env.SHADIBRAIN_HOME = tmp;
	try {
		const sid = "node-unit-session";
		const err = "AssertionError: expected 200 at line 42 (0x7ffee123)";
		assert.equal(observeTool(sid, "Bash", {}, err).action, "ok");
		assert.equal(observeTool(sid, "Bash", {}, err).action, "ok");
		assert.equal(observeTool(sid, "Bash", {}, err).action, "warn");
		assert.equal(observeTool(sid, "Bash", {}, err).action, "block");

		const reset = observeTool(sid, "Bash", { command: "npm test" }, "All 42 tests passed");
		assert.equal(reset.action, "reset");
		assert.equal(observeTool(sid, "Bash", {}, err).action, "ok");
	} finally {
		if (prevHome === undefined) delete process.env.SHADIBRAIN_HOME;
		else process.env.SHADIBRAIN_HOME = prevHome;
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("in-process loop-gate blocks edit thrashing after 5 edits while errors active", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-loop-thrash-"));
	const prevHome = process.env.SHADIBRAIN_HOME;
	process.env.SHADIBRAIN_HOME = tmp;
	try {
		const sid = "thrash-session";
		observeTool(sid, "Bash", { command: "npm test" }, "TypeError: boom");
		for (let i = 1; i <= 4; i++) {
			assert.equal(
				observeTool(sid, "Edit", { file_path: "src/app.js" }, "").action,
				"ok",
			);
		}
		const fifth = observeTool(sid, "Edit", { file_path: "src/app.js" }, "");
		assert.equal(fifth.action, "block");
		assert.equal(fifth.edits, 5);
	} finally {
		if (prevHome === undefined) delete process.env.SHADIBRAIN_HOME;
		else process.env.SHADIBRAIN_HOME = prevHome;
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("clean non-test Bash call hits zero-I/O fast path and creates no state file", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-loop-fast-"));
	const prevHome = process.env.SHADIBRAIN_HOME;
	process.env.SHADIBRAIN_HOME = tmp;
	try {
		const sid = "clean-fast-session";
		const res = observeTool(
			sid,
			"Bash",
			{ command: "git status" },
			"On branch main\nnothing to commit",
		);
		assert.equal(res.action, "ok");
		assert.equal(fs.existsSync(stateFile(sid)), false);
	} finally {
		if (prevHome === undefined) delete process.env.SHADIBRAIN_HOME;
		else process.env.SHADIBRAIN_HOME = prevHome;
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("CLI hook emits warn systemMessage on 3rd failure and exits 2 on 4th failure", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-loop-cli-"));
	try {
		const env = { ...process.env, SHADIBRAIN_HOME: tmp };
		const payload = JSON.stringify({
			session_id: "cli-sess",
			tool_name: "Bash",
			tool_input: { command: "node app.js" },
			tool_response: "SyntaxError: unexpected token at line 9",
		});
		const run = () =>
			spawnSync(process.execPath, [LOOP_GATE_SCRIPT], {
				input: payload,
				env,
				encoding: "utf8",
				windowsHide: true,
			});

		assert.equal(run().status, 0);
		assert.equal(run().status, 0);
		const third = run();
		assert.equal(third.status, 0);
		assert.match(third.stdout, /LOOP BREAKER WARNING/);
		const fourth = run();
		assert.equal(fourth.status, 2);
		assert.match(fourth.stderr, /LOOP BREAKER/);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("normalizeError strips hex addresses, timestamps, and line numbers", () => {
	const a = normalizeError("Error: failed at line 12 (0xdeadbeef) 2026-12-31T10:00:00Z");
	const b = normalizeError("Error: failed at line 99 (0x1234abcd) 2026-12-31T11:30:00Z");
	assert.equal(a, b);
});
