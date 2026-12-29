const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawnSync } = require("child_process");
const {
	COMPANION_CLIS,
	checkCompanions,
	installCompanions,
	formatBootstrap,
} = require("../src/core/bootstrap");

const CLI = path.resolve(__dirname, "..", "bin", "shadibrain.js");

test("checkCompanions detects installed and missing CLIs", () => {
	const checkCmd = (bin) => {
		if (bin === "rtk") return { ok: true, version: "rtk 0.9.1" };
		if (bin === "sg") return { ok: true, version: "ast-grep 0.36.0" };
		return { ok: false, version: null };
	};
	const rep = checkCompanions({ checkCmd });
	assert.equal(COMPANION_CLIS.length, 4);
	assert.equal(rep.ok, false);
	assert.deepEqual(rep.installed, ["rtk", "ast-grep"]);
	assert.deepEqual(rep.missing, ["semgrep", "blood-browser"]);
});

test("installCompanions dry-run selects available package managers and skips installed", () => {
	const checkCmd = (bin) =>
		bin === "rtk" ? { ok: true, version: "rtk 0.9.1" } : { ok: false, version: null };
	const hasBin = (mgr) => mgr === "npm" || mgr === "pipx";
	const rep = installCompanions({
		dryRun: true,
		platform: "win32",
		checkCmd,
		hasBin,
	});
	assert.equal(rep.ok, true);
	const byId = Object.fromEntries(rep.results.map((r) => [r.id, r]));
	assert.equal(byId.rtk.status, "already-installed");
	assert.equal(byId["ast-grep"].status, "would-install");
	assert.match(byId["ast-grep"].command, /npm install -g @ast-grep\/cli/);
	assert.equal(byId.semgrep.status, "would-install");
	assert.match(byId.semgrep.command, /pipx install semgrep/);
	assert.equal(byId["blood-browser"].status, "would-install");
	assert.match(
		byId["blood-browser"].command,
		/npm install -g @context-dot-dev\/blood-browser/,
	);
	assert.match(formatBootstrap(rep), /\[plan\]/);
});

test("installCompanions executes installs, handles failures, and filters with only", () => {
	let installedRtk = false;
	const checkCmd = (bin) =>
		bin === "rtk" && installedRtk
			? { ok: true, version: "rtk 0.9.2" }
			: { ok: false, version: null };
	const hasBin = (mgr) => mgr === "cargo";
	const exec = (cmd, args) => {
		if (cmd === "cargo" && args.includes("rtk")) {
			installedRtk = true;
			return { ok: true, status: 0, stdout: "ok", stderr: "", error: null };
		}
		return { ok: false, status: 1, stdout: "", stderr: "network error", error: null };
	};
	const rep = installCompanions({
		only: "rtk,semgrep",
		platform: "win32",
		checkCmd,
		hasBin,
		exec,
	});
	assert.equal(rep.results.length, 2);
	assert.equal(rep.ok, false);
	assert.equal(rep.results[0].id, "rtk");
	assert.equal(rep.results[0].status, "installed");
	assert.equal(rep.results[1].id, "semgrep");
	assert.equal(rep.results[1].status, "no-installer");
});

test("CLI shadibrain doctor --install --dry-run --json returns structured plan", () => {
	const r = spawnSync(
		process.execPath,
		[CLI, "doctor", "--install", "--dry-run", "--json"],
		{ encoding: "utf8", timeout: 15000, windowsHide: true },
	);
	assert.ok(r.stdout && r.stdout.trim().startsWith("{"), r.stderr || r.stdout);
	const data = JSON.parse(r.stdout);
	assert.equal(data.dryRun, true);
	assert.equal(data.results.length, 4);
	assert.deepEqual(
		data.results.map((x) => x.id),
		["rtk", "ast-grep", "semgrep", "blood-browser"],
	);
});
