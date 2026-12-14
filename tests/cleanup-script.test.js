// Verification tests for src/core/legacy-cleanup.js:
// covers both settings.json claude-mem disabling and fail-closed legacy artifact cleanup.
// Cross-platform (Windows, macOS, Linux); never touches real user directories.

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const SCRIPT = path.resolve(
	__dirname,
	"..",
	"src",
	"core",
	"legacy-cleanup.js",
);
const {
	cleanupLegacyArtifacts,
	detectLegacyConflicts,
} = require("../src/core/legacy-cleanup");
const { runDoctor } = require("../src/core/doctor");

const SYNTH_SETTINGS = {
	enabledPlugins: {
		"core@core": true,
		"claude-mem@thedotmack": true,
		"lint@lint": true,
	},
	extraKnownMarketplaces: {
		thedotmack: { source: { source: "github", repo: "x/y" } },
		core: { source: { source: "github", repo: "a/b" } },
	},
	env: { KEEP: "1" },
};

function put(filePath, text = "x") {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, text);
	return filePath;
}

function mkSettings(t, cfg = SYNTH_SETTINGS, rawText) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-disable-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const file = path.join(dir, "settings.json");
	fs.writeFileSync(
		file,
		rawText !== undefined ? rawText : `${JSON.stringify(cfg, null, 2)}\n`,
	);
	return { dir, file };
}

function runDisable(file, ...flags) {
	return spawnSync(
		process.execPath,
		[SCRIPT, "--disable-settings", "--file", file, ...flags],
		{ encoding: "utf8" },
	);
}

const listBackups = (dir) =>
	fs.readdirSync(dir).filter((n) => n.includes(".bak-claude-mem-"));

function mkLayout(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "sb-cleanup-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const layout = {
		root,
		appData: path.join(root, "AppData", "Local", "claude-mem"),
		dbDir: path.join(root, ".claude-mem"),
		cache: path.join(root, ".claude", "plugins", "cache", "thedotmack"),
		backupDir: path.join(
			root,
			".claude",
			"shadibrain",
			"backups",
			"legacy-cleanup",
		),
	};
	put(path.join(layout.appData, "user-path.bak"), "PATH-before");
	put(path.join(layout.cache, "plugin.txt"), "cached");
	return layout;
}

function freePort() {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.once("error", reject);
		srv.listen(0, "127.0.0.1", () => {
			const port = srv.address().port;
			srv.close(() => resolve(port));
		});
	});
}

function runCleanupCli(layout, port, ...extra) {
	const r = spawnSync(
		process.execPath,
		[
			SCRIPT,
			"--cleanup",
			"--root",
			layout.root,
			"--port",
			String(port),
			...extra,
		],
		{ encoding: "utf8", timeout: 30000 },
	);
	return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

// --- Part A: disable-claude-mem settings disabler ---

test("--check reports pending removals and changes nothing", (t) => {
	const { dir, file } = mkSettings(t);
	const before = fs.readFileSync(file, "utf8");
	const r = runDisable(file, "--check");
	assert.equal(r.status, 1);
	assert.match(r.stdout, /would remove enabledPlugins\.claude-mem@thedotmack/);
	assert.match(r.stdout, /would remove extraKnownMarketplaces\.thedotmack/);
	assert.equal(fs.readFileSync(file, "utf8"), before);
	assert.deepEqual(listBackups(dir), []);
});

test("apply removes only claude-mem entries, keeps the rest, and backs up original", (t) => {
	const { dir, file } = mkSettings(t);
	const before = fs.readFileSync(file, "utf8");
	const r = runDisable(file);
	assert.equal(r.status, 0, r.stderr);
	const rawAfter = fs.readFileSync(file, "utf8");
	assert.equal(rawAfter.endsWith("\n"), true);
	const after = JSON.parse(rawAfter);
	assert.deepEqual(after.enabledPlugins, {
		"core@core": true,
		"lint@lint": true,
	});
	assert.deepEqual(Object.keys(after.extraKnownMarketplaces), ["core"]);
	assert.deepEqual(after.env, { KEEP: "1" });
	const backups = listBackups(dir);
	assert.equal(backups.length, 1);
	assert.equal(fs.readFileSync(path.join(dir, backups[0]), "utf8"), before);
});

test("a second run is a clean no-op with exit 0 and no new backup", (t) => {
	const { dir, file } = mkSettings(t);
	assert.equal(runDisable(file).status, 0);
	const once = fs.readFileSync(file, "utf8");
	const r = runDisable(file);
	assert.equal(r.status, 0);
	assert.match(r.stdout, /^clean:/);
	assert.equal(fs.readFileSync(file, "utf8"), once);
	assert.equal(listBackups(dir).length, 1);
	assert.equal(runDisable(file, "--check").status, 0);
});

test("marketplace stays when another plugin still uses @thedotmack", (t) => {
	const cfg = {
		...SYNTH_SETTINGS,
		enabledPlugins: {
			...SYNTH_SETTINGS.enabledPlugins,
			"other@thedotmack": true,
		},
	};
	const { file } = mkSettings(t, cfg);
	assert.equal(runDisable(file).status, 0);
	const after = JSON.parse(fs.readFileSync(file, "utf8"));
	assert.ok(after.extraKnownMarketplaces.thedotmack);
	assert.equal(after.enabledPlugins["claude-mem@thedotmack"], undefined);
	assert.equal(after.enabledPlugins["other@thedotmack"], true);
});

test("invalid JSON exits 2 and leaves the settings file untouched", (t) => {
	const { dir, file } = mkSettings(t, null, "{ not json");
	const r = runDisable(file);
	assert.equal(r.status, 2);
	assert.equal(fs.readFileSync(file, "utf8"), "{ not json");
	assert.deepEqual(listBackups(dir), []);
});

test("doctor and conflict detector read the edited copy cleanly without claude-mem", async (t) => {
	const { dir, file } = mkSettings(t);
	assert.equal(runDisable(file).status, 0);
	const rep = runDoctor({
		claudeDir: dir,
		homeDir: dir,
		envPath: "",
		skipHooks: true,
	});
	assert.equal(rep.settings.exists, true);
	assert.equal(rep.settings.error, undefined);
	const conflict = await detectLegacyConflicts({
		root: dir,
		claudeDir: dir,
		settingsPath: file,
		port: await freePort(),
	});
	assert.deepEqual(conflict.settingsAudit.pending, []);
	assert.equal(conflict.settingsAudit.hasPlugin, false);
});

// --- Part B: legacy artifact conflict detector & safe cleanup ---

test("no .claude-mem folder: skips re-archive, saves user-path.bak, deletes targets", async (t) => {
	const layout = mkLayout(t);
	const r = runCleanupCli(layout, await freePort());
	assert.equal(r.code, 0, r.out);
	assert.match(r.out, /re-archive skipped/);
	assert.equal(
		fs.readFileSync(path.join(layout.backupDir, "user-path.bak"), "utf8"),
		"PATH-before",
	);
	assert.equal(fs.existsSync(layout.appData), false);
	assert.equal(fs.existsSync(layout.cache), false);
});

test("an existing user-path.bak copy is never overwritten", async (t) => {
	const layout = mkLayout(t);
	put(path.join(layout.backupDir, "user-path.bak"), "OLDER-COPY");
	const r = runCleanupCli(layout, await freePort());
	assert.equal(r.code, 0, r.out);
	assert.equal(
		fs.readFileSync(path.join(layout.backupDir, "user-path.bak"), "utf8"),
		"OLDER-COPY",
	);
	const extra = fs
		.readdirSync(layout.backupDir)
		.filter((n) => /^user-path-.*\.bak$/.test(n));
	assert.equal(extra.length, 1, r.out);
	assert.equal(
		fs.readFileSync(path.join(layout.backupDir, extra[0]), "utf8"),
		"PATH-before",
	);
});

test("files in .claude-mem without claude-mem.db: stops and deletes nothing", async (t) => {
	const layout = mkLayout(t);
	put(path.join(layout.dbDir, "settings.json"), '{"keep":"me"}');
	const r = runCleanupCli(layout, await freePort());
	assert.notEqual(r.code, 0);
	assert.match(r.out, /STOP: .*holds 1 file\(s\) but no claude-mem\.db/);
	assert.equal(fs.existsSync(path.join(layout.dbDir, "settings.json")), true);
	assert.equal(fs.existsSync(layout.appData), true);
	assert.equal(fs.existsSync(layout.cache), true);
	assert.equal(
		fs.existsSync(path.join(layout.backupDir, "user-path.bak")),
		false,
	);
});

test("empty .claude-mem folder (with chroma subdir) is removed cleanly", async (t) => {
	const layout = mkLayout(t);
	fs.mkdirSync(path.join(layout.dbDir, "chroma"), { recursive: true });
	const r = runCleanupCli(layout, await freePort());
	assert.equal(r.code, 0, r.out);
	assert.equal(fs.existsSync(layout.dbDir), false);
});

test("an active listener on the port stops cleanup before any delete", async (t) => {
	const layout = mkLayout(t);
	const srv = net.createServer((sock) => sock.destroy());
	await new Promise((res) => srv.listen(0, "127.0.0.1", res));
	t.after(() => srv.close());
	const r = runCleanupCli(layout, srv.address().port);
	assert.notEqual(r.code, 0);
	assert.match(r.out, /STOP: something listens on port/);
	assert.equal(fs.existsSync(layout.appData), true);
	assert.equal(fs.existsSync(layout.cache), true);
});

test("non-refused port state fails closed (invalid port and EACCES stub)", async (t) => {
	const layout = mkLayout(t);
	const r = runCleanupCli(layout, 70000);
	assert.notEqual(r.code, 0);
	assert.match(r.out, /STOP: cannot confirm port 70000 is free/);
	assert.equal(fs.existsSync(layout.appData), true);
	assert.equal(fs.existsSync(layout.cache), true);

	const fakeConnect = () => {
		const sock = new EventEmitter();
		sock.setTimeout = () => {};
		sock.destroy = () => {};
		process.nextTick(() =>
			sock.emit(
				"error",
				Object.assign(new Error("denied"), { code: "EACCES" }),
			),
		);
		return sock;
	};
	const res = await cleanupLegacyArtifacts({
		root: layout.root,
		port: 37777,
		connect: fakeConnect,
	});
	assert.equal(res.ok, false);
	assert.match(
		res.reason,
		/STOP: cannot confirm port 37777 is free \(EACCES\)/,
	);
	assert.equal(fs.existsSync(layout.cache), true);
});

test("--check deletes and copies nothing while reporting planned actions", async (t) => {
	const layout = mkLayout(t);
	const r = runCleanupCli(layout, await freePort(), "--check");
	assert.equal(r.code, 0, r.out);
	assert.match(r.out, /would delete: .*thedotmack/);
	assert.match(r.out, /would copy user-path\.bak/);
	assert.equal(fs.existsSync(layout.appData), true);
	assert.equal(fs.existsSync(layout.cache), true);
	assert.equal(
		fs.existsSync(path.join(layout.backupDir, "user-path.bak")),
		false,
	);
});

test("with claude-mem.db: archives with SHA-256 verification before deleting", async (t) => {
	const layout = mkLayout(t);
	put(path.join(layout.dbDir, "claude-mem.db"), "SQLite format 3\0synthetic");
	const r = runCleanupCli(layout, await freePort());
	assert.equal(r.code, 0, r.out);
	assert.match(
		r.out,
		/re-archive ok: .*claude-mem-final-.*\.db sha256 [0-9a-f]{64}/,
	);
	const archived = fs
		.readdirSync(layout.backupDir)
		.filter((n) => /^claude-mem-final-.*\.db$/.test(n));
	assert.equal(archived.length, 1);
	assert.equal(fs.existsSync(layout.dbDir), false);
	assert.equal(fs.existsSync(layout.appData), false);
	assert.equal(fs.existsSync(layout.cache), false);
});

test("with claude-mem.db: failed re-archive stops and deletes nothing", async (t) => {
	const layout = mkLayout(t);
	put(path.join(layout.dbDir, "claude-mem.db"), "SQLite format 3\0synthetic");
	const res = await cleanupLegacyArtifacts({
		root: layout.root,
		port: await freePort(),
		rearchive: async () => ({ ok: false, error: "disk full" }),
	});
	assert.equal(res.ok, false);
	assert.match(res.reason, /STOP: re-archive failed \(disk full\)/);
	assert.equal(fs.existsSync(layout.dbDir), true);
	assert.equal(fs.existsSync(layout.appData), true);
	assert.equal(fs.existsSync(layout.cache), true);
});
