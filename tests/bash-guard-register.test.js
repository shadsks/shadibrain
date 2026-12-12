// Seam tests for src/guards/bash-guard-register.js: settings merge, idempotency,
// undo, strict UTF-8 & JSON validation, symlink handling, and atomic backup order.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const reg = require("../src/guards/bash-guard-register");

const SCRIPT = path.resolve(
	__dirname,
	"..",
	"src",
	"guards",
	"bash-guard-register.js",
);
const GUARD = reg.buildEntry();
const OTHER = {
	matcher: "Read",
	hooks: [{ type: "command", command: 'node "x/other.js"' }],
};
const OTHER2 = { hooks: [{ type: "command", command: "echo two" }] };

function withSettings(content, fn) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-bgreg-"));
	const file = path.join(dir, "settings.json");
	fs.writeFileSync(
		file,
		typeof content === "string"
			? content
			: `${JSON.stringify(content, null, 2)}\n`,
	);
	try {
		fn({ dir, file });
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

const run = (file, ...flags) =>
	spawnSync(process.execPath, [SCRIPT, file, ...flags], {
		encoding: "utf8",
		windowsHide: true,
	});
const load = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

test("adds guard to empty settings with 2-space indent and trailing LF", () => {
	withSettings({}, ({ file }) => {
		const r = run(file);
		assert.equal(r.status, 0, r.stderr);
		assert.deepEqual(load(file), { hooks: { PreToolUse: [GUARD] } });
		const text = fs.readFileSync(file, "utf8");
		assert.equal(text.endsWith("}\n"), true);
		assert.equal(text.includes('\n  "hooks": {'), true);
	});
});

test("appends after existing PreToolUse entries and preserves key and hook order", () => {
	const start = {
		model: "x",
		hooks: {
			SessionStart: [OTHER2],
			PreToolUse: [OTHER, OTHER2],
			Stop: [OTHER],
		},
		permissions: { deny: ["a"] },
	};
	withSettings(start, ({ file }) => {
		assert.equal(run(file).status, 0);
		const out = load(file);
		assert.deepEqual(out.hooks.PreToolUse, [OTHER, OTHER2, GUARD]);
		assert.deepEqual(Object.keys(out), ["model", "hooks", "permissions"]);
		assert.deepEqual(Object.keys(out.hooks), [
			"SessionStart",
			"PreToolUse",
			"Stop",
		]);
		assert.deepEqual(out.hooks.SessionStart, start.hooks.SessionStart);
		assert.deepEqual(out.permissions, start.permissions);
	});
});

test("second run is idempotent, prints existing matcher, and writes no backup", () => {
	const edited = { matcher: "HandEditedMatcher", hooks: [GUARD.hooks[0]] };
	withSettings({ hooks: { PreToolUse: [edited] } }, ({ file }) => {
		const first = fs.readFileSync(file, "utf8");
		const r = run(file);
		assert.equal(r.status, 0);
		assert.match(r.stdout, /already registered/i);
		assert.equal(r.stdout.includes("HandEditedMatcher"), true);
		assert.equal(fs.readFileSync(file, "utf8"), first);
		assert.equal(fs.existsSync(`${file}.bak-bashguard`), false);
	});
});

test("undo removes only the guard entry, preserves sibling hooks in shared groups, and round-trips", () => {
	withSettings(
		{ hooks: { PreToolUse: [OTHER, GUARD, OTHER2] } },
		({ file }) => {
			const r = run(file, "--undo");
			assert.equal(r.status, 0, r.stderr);
			assert.deepEqual(load(file).hooks.PreToolUse, [OTHER, OTHER2]);
		},
	);

	const shared = { matcher: "Bash", hooks: [OTHER.hooks[0], GUARD.hooks[0]] };
	withSettings({ hooks: { PreToolUse: [shared] } }, ({ file }) => {
		assert.equal(run(file, "--undo").status, 0);
		assert.deepEqual(load(file).hooks.PreToolUse, [
			{ matcher: "Bash", hooks: [OTHER.hooks[0]] },
		]);
	});

	const start = { a: 1, hooks: { PreToolUse: [OTHER] } };
	withSettings(start, ({ file }) => {
		assert.equal(run(file).status, 0);
		assert.equal(run(file, "--undo").status, 0);
		assert.deepEqual(load(file), start);
	});

	// Undo when absent changes nothing and creates no backup
	withSettings({ hooks: { PreToolUse: [OTHER] } }, ({ file }) => {
		const before = fs.readFileSync(file, "utf8");
		const r = run(file, "--undo");
		assert.equal(r.status, 0);
		assert.match(r.stdout, /not registered/i);
		assert.equal(fs.readFileSync(file, "utf8"), before);
		assert.equal(fs.existsSync(`${file}.bak-bashguard`), false);
	});
});

test("rejects bad JSON, invalid shapes, missing file, and missing args without modifying disk", () => {
	const bad = '{ "hooks": { oops';
	withSettings(bad, ({ dir, file }) => {
		for (const flags of [[], ["--undo"]]) {
			const r = run(file, ...flags);
			assert.equal(r.status, 1);
			assert.match(r.stderr, /JSON/i);
			assert.equal(fs.readFileSync(file, "utf8"), bad);
			assert.deepEqual(fs.readdirSync(dir), ["settings.json"]);
		}
	});

	for (const shape of [[], { hooks: [] }, { hooks: { PreToolUse: {} } }]) {
		withSettings(shape, ({ dir, file }) => {
			const before = fs.readFileSync(file, "utf8");
			assert.equal(run(file).status, 1);
			assert.equal(fs.readFileSync(file, "utf8"), before);
			assert.deepEqual(fs.readdirSync(dir), ["settings.json"]);
		});
	}

	withSettings({}, ({ dir }) => {
		assert.equal(run(path.join(dir, "nope.json")).status, 1);
		assert.deepEqual(fs.readdirSync(dir), ["settings.json"]);
	});

	const noArg = spawnSync(process.execPath, [SCRIPT], {
		encoding: "utf8",
		windowsHide: true,
	});
	assert.equal(noArg.status, 2);
	assert.match(noArg.stderr, /usage/i);
});

test("rejects non-UTF-8 bytes, strips UTF-8 BOM, and normalizes CRLF to LF", () => {
	const bytes = Buffer.concat([
		Buffer.from('{"note":"caf'),
		Buffer.from([0xe9]),
		Buffer.from('"}\n'),
	]);
	withSettings("", ({ dir, file }) => {
		fs.writeFileSync(file, bytes);
		for (const flags of [[], ["--undo"]]) {
			const r = run(file, ...flags);
			assert.equal(r.status, 1);
			assert.match(r.stderr, /UTF-8/i);
			assert.equal(fs.readFileSync(file).equals(bytes), true);
			assert.deepEqual(fs.readdirSync(dir), ["settings.json"]);
		}
	});

	withSettings("", ({ file }) => {
		fs.writeFileSync(
			file,
			Buffer.concat([
				Buffer.from([0xef, 0xbb, 0xbf]),
				Buffer.from('{"a":1}\n'),
			]),
		);
		const r = run(file);
		assert.equal(r.status, 0, r.stderr);
		const out = fs.readFileSync(file);
		assert.notEqual(out[0], 0xef);
		assert.deepEqual(JSON.parse(out.toString("utf8")), {
			a: 1,
			hooks: { PreToolUse: [GUARD] },
		});
	});

	withSettings("", ({ file }) => {
		fs.writeFileSync(file, '{\r\n  "a": 1\r\n}\r\n');
		assert.equal(run(file).status, 0);
		const text = fs.readFileSync(file, "utf8");
		assert.equal(text.includes("\r"), false);
		assert.deepEqual(JSON.parse(text), {
			a: 1,
			hooks: { PreToolUse: [GUARD] },
		});
	});
});

test("matches path-end guard names across quotes, uppercase, and shell operators while keeping look-alikes", () => {
	const quoted = {
		hooks: [
			{ type: "command", command: "node '/opt/shadibrain/bash-guard.js'" },
		],
	};
	const upper = {
		hooks: [{ type: "command", command: 'node "/opt/BASH-GUARD.js"' }],
	};
	const withOps = [
		"bash-guard.js;",
		"bash-guard.js&&echo ok",
		"bash-guard.js|tee log",
	].map((tail) => ({
		hooks: [{ type: "command", command: `node /opt/${tail}` }],
	}));
	const lookalikes = [
		"node /opt/old-bash-guard.js.copy",
		"node /opt/not-bash-guard.js",
		"node /opt/bash-guard.json",
		"node /opt/bash-guard.jsx",
	].map((command) => ({ hooks: [{ type: "command", command }] }));

	withSettings(
		{
			hooks: { PreToolUse: [quoted, upper, ...withOps, ...lookalikes, OTHER] },
		},
		({ file }) => {
			const r = run(file, "--undo");
			assert.equal(r.status, 0, r.stderr);
			assert.deepEqual(load(file).hooks.PreToolUse, [...lookalikes, OTHER]);
		},
	);
});

test("atomic write order: failed temp write preserves older backup, failed backup preserves original and cleans temp", (t) => {
	const preload = path.join(os.tmpdir(), `sb-bgreg-fail-${process.pid}.js`);
	fs.writeFileSync(
		preload,
		[
			"const fs = require('fs');",
			"const real = fs.writeFileSync;",
			"fs.writeFileSync = function (p, ...a) { if (String(p).includes('tmp-bashguard')) { const e = new Error('simulated'); e.code = 'EACCES'; throw e; } return real.call(this, p, ...a); };",
		].join("\n"),
	);
	t.after(() => fs.rmSync(preload, { force: true }));

	withSettings({ hooks: { PreToolUse: [OTHER] } }, ({ dir, file }) => {
		const oldBackup = Buffer.from("OLDER BACKUP bytes");
		fs.writeFileSync(`${file}.bak-bashguard`, oldBackup);
		const before = fs.readFileSync(file);
		const r = spawnSync(process.execPath, ["-r", preload, SCRIPT, file], {
			encoding: "utf8",
			windowsHide: true,
		});
		assert.equal(r.status, 1);
		assert.match(r.stderr, /write failed, original file kept/);
		assert.equal(fs.readFileSync(file).equals(before), true);
		assert.equal(
			fs.readFileSync(`${file}.bak-bashguard`).equals(oldBackup),
			true,
		);
		assert.deepEqual(fs.readdirSync(dir).sort(), [
			"settings.json",
			"settings.json.bak-bashguard",
		]);
	});

	withSettings({ hooks: { PreToolUse: [OTHER] } }, ({ dir, file }) => {
		fs.mkdirSync(`${file}.bak-bashguard`);
		const before = fs.readFileSync(file);
		const r = run(file);
		assert.equal(r.status, 1);
		assert.match(r.stderr, /backup failed/);
		assert.equal(fs.readFileSync(file).equals(before), true);
		assert.deepEqual(fs.readdirSync(dir).sort(), [
			"settings.json",
			"settings.json.bak-bashguard",
		]);
	});
});

test("read-only settings file exits 1 without backup, and symlinked settings file stays a symlink", (t) => {
	withSettings({ hooks: {} }, ({ dir, file }) => {
		fs.chmodSync(file, 0o444);
		try {
			const before = fs.readFileSync(file, "utf8");
			const r = run(file);
			assert.equal(r.status, 1);
			assert.match(r.stderr, /read-only|not writable/i);
			assert.equal(fs.readFileSync(file, "utf8"), before);
			assert.deepEqual(fs.readdirSync(dir), ["settings.json"]);
		} finally {
			fs.chmodSync(file, 0o644);
		}
	});

	withSettings({}, ({ dir, file }) => {
		const link = path.join(dir, "link.json");
		try {
			fs.symlinkSync(file, link);
		} catch (e) {
			t.skip(`symlink not permitted: ${e.code}`);
			return;
		}
		const r = run(link);
		assert.equal(r.status, 0, r.stderr);
		assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
		assert.deepEqual(load(file), { hooks: { PreToolUse: [GUARD] } });
	});
});
