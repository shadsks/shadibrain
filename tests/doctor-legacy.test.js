// Regression tests for doctor-legacy leftover checks and local worker port probing.
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("events");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");

const doctor = require("../src/core/doctor");

function mkEnv(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "sb-doc-legacy-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const claude = path.join(root, "claude");
	const home = path.join(root, "home");
	const bin = path.join(root, "bin");
	for (const d of [claude, home, bin]) fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(path.join(claude, "settings.json"), "{}\n");
	return { root, claude, home, bin };
}

function listenEphemeral() {
	return new Promise((resolve) => {
		const server = net.createServer((sock) => sock.destroy());
		server.listen(0, "127.0.0.1", () => resolve(server));
	});
}

function fakeSocket(act) {
	const s = new EventEmitter();
	s.setTimeout = (_ms, cb) => {
		s.onTimeout = cb;
	};
	s.destroy = () => {};
	setImmediate(() => act(s));
	return s;
}

const emitErr = (code) => (s) =>
	s.emit("error", Object.assign(new Error(code), { code }));

test("clean environment passes all three legacy leftover checks", (t) => {
	const env = mkEnv(t);
	const res = doctor.auditLegacyLeftovers({
		claudeDir: env.claude,
		homeDir: env.home,
		envPath: env.bin,
	});
	assert.equal(res.issues.length, 0);
	assert.equal(res.ok.length, 3);
	assert.ok(res.ok.includes("no claude-mem plugin cache"));
	assert.ok(res.ok.includes("no ~/.claude-mem folder"));
	assert.ok(res.ok.includes("mem0 not on PATH"));
});

test("detects legacy claude-mem plugin cache, ~/.claude-mem folder, and mem0 on PATH", (t) => {
	const env = mkEnv(t);
	fs.mkdirSync(path.join(env.claude, "plugins", "cache", "thedotmack"), {
		recursive: true,
	});
	fs.mkdirSync(path.join(env.home, ".claude-mem"), { recursive: true });
	fs.writeFileSync(path.join(env.bin, "mem0"), "");
	fs.writeFileSync(path.join(env.bin, "mem0.cmd"), "");

	const res = doctor.auditLegacyLeftovers({
		claudeDir: env.claude,
		homeDir: env.home,
		envPath: env.bin,
	});
	assert.equal(res.issues.length, 3);
	assert.ok(res.issues.some((i) => i.includes("thedotmack")));
	assert.ok(res.issues.some((i) => i.includes(".claude-mem")));
	assert.ok(res.issues.some((i) => i.includes("mem0 CLI")));

	const rep = doctor.runDoctor({
		claudeDir: env.claude,
		homeDir: env.home,
		envPath: env.bin,
		skipHooks: true,
	});
	const legacyCheck = rep.checks.find(
		(c) => c.name === "Legacy memory leftovers",
	);
	assert.equal(legacyCheck.status, "warn");
});

test("only ECONNREFUSED counts as free port; other errors and timeouts return warn", async () => {
	const refused = await doctor.legacyPortCheck(1, 50, () =>
		fakeSocket(emitErr("ECONNREFUSED")),
	);
	assert.match(refused.ok, /nothing listens on 127\.0\.0\.1:1\b/);
	assert.equal(refused.warn, undefined);
	assert.equal(refused.issue, undefined);

	const eacces = await doctor.legacyPortCheck(1, 50, () =>
		fakeSocket(emitErr("EACCES")),
	);
	assert.match(eacces.warn, /EACCES/);
	assert.equal(eacces.ok, undefined);
	assert.equal(eacces.issue, undefined);

	const timedOut = await doctor.legacyPortCheck(1, 20, () =>
		fakeSocket((s) => setTimeout(() => s.onTimeout(), 5)),
	);
	assert.match(timedOut.warn, /ETIMEDOUT/i);
	assert.equal(timedOut.ok, undefined);
});

test("legacyPortCheck detects a live local listener and completes quickly", async (t) => {
	const server = await listenEphemeral();
	t.after(() => server.close());
	const port = server.address().port;

	const env = mkEnv(t);
	const t0 = Date.now();
	const rep = await doctor.runDoctorAsync({
		claudeDir: env.claude,
		homeDir: env.home,
		envPath: env.bin,
		legacyPort: port,
		skipHooks: true,
	});
	const elapsed = Date.now() - t0;

	assert.match(
		rep.legacyPort.issue,
		new RegExp(`something listens on 127\\.0\\.0\\.1:${port}`),
	);
	assert.ok(
		rep.checks.some(
			(c) => c.name === "Legacy worker port probe" && c.status === "warn",
		),
	);
	assert.ok(elapsed < 4000, `runDoctorAsync took ${elapsed}ms`);
});
