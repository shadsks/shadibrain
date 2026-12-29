#!/usr/bin/env node

// shadibrain Companion CLI Bootstrap Installer (`shadibrain doctor --install`).
// Auto-detects and provisions optional companion CLIs (rtk, ast-grep, semgrep, blood-browser)
// using whichever package manager is already available on the host (npm, cargo, pipx, pip, brew).
// Zero runtime dependencies.

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

function defaultCheckCmd(bin, args = ["--version"]) {
	const r = spawnSync(bin, args, {
		encoding: "utf8",
		timeout: 3500,
		windowsHide: true,
		shell: process.platform === "win32",
	});
	if (r.error || r.status !== 0) return { ok: false, version: null };
	const line = (r.stdout || r.stderr || "").trim().split(/\r?\n/)[0] || "ok";
	return { ok: true, version: line };
}

function defaultHasBin(name, envPath = process.env.PATH || "") {
	const dirs = String(envPath).split(path.delimiter).filter(Boolean);
	const exts =
		process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
	return dirs.some((d) =>
		exts.some((x) => {
			try {
				return fs.statSync(path.join(d, name + x)).isFile();
			} catch {
				return false;
			}
		}),
	);
}

function defaultExec(cmd, args) {
	const r = spawnSync(cmd, args, {
		encoding: "utf8",
		timeout: 180000,
		windowsHide: true,
		shell: process.platform === "win32",
	});
	return {
		ok: !r.error && r.status === 0,
		status: r.status,
		stdout: (r.stdout || "").trim(),
		stderr: (r.stderr || "").trim(),
		error: r.error ? r.error.message : null,
	};
}

const COMPANION_CLIS = [
	{
		id: "rtk",
		name: "rtk",
		description: "Terminal output token compressor",
		detect(checkCmd) {
			return checkCmd("rtk", ["--version"]);
		},
		installCandidates(platform) {
			const list = [{ mgr: "cargo", cmd: "cargo", args: ["install", "rtk"] }];
			if (platform !== "win32") {
				list.unshift({ mgr: "brew", cmd: "brew", args: ["install", "rtk"] });
			}
			return list;
		},
	},
	{
		id: "ast-grep",
		name: "ast-grep",
		description: "Structural AST security & smell linter",
		detect(checkCmd) {
			const sg = checkCmd("sg", ["--version"]);
			if (sg.ok && /ast-grep/i.test(sg.version || "")) return sg;
			return checkCmd("ast-grep", ["--version"]);
		},
		installCandidates(platform) {
			const list = [
				{ mgr: "npm", cmd: "npm", args: ["install", "-g", "@ast-grep/cli"] },
				{
					mgr: "cargo",
					cmd: "cargo",
					args: ["install", "ast-grep", "--locked"],
				},
			];
			if (platform !== "win32") {
				list.push({ mgr: "brew", cmd: "brew", args: ["install", "ast-grep"] });
			}
			return list;
		},
	},
	{
		id: "semgrep",
		name: "semgrep",
		description: "CWE-mapped static security scanner",
		detect(checkCmd) {
			return checkCmd("semgrep", ["--version"]);
		},
		installCandidates(platform) {
			const py = platform === "win32" ? "python" : "python3";
			const list = [
				{ mgr: "pipx", cmd: "pipx", args: ["install", "semgrep"] },
				{
					mgr: py,
					cmd: py,
					args: ["-m", "pip", "install", "--user", "semgrep"],
				},
			];
			if (platform !== "win32") {
				list.push({ mgr: "brew", cmd: "brew", args: ["install", "semgrep"] });
			}
			return list;
		},
	},
	{
		id: "blood-browser",
		name: "blood-browser",
		description: "Native headless browser & scraping engine",
		detect(checkCmd) {
			return checkCmd("blood-browser", ["--version"]);
		},
		installCandidates() {
			return [
				{
					mgr: "npm",
					cmd: "npm",
					args: ["install", "-g", "@context-dot-dev/blood-browser"],
				},
				{
					mgr: "cargo",
					cmd: "cargo",
					args: ["install", "blood-browser"],
				},
			];
		},
	},
];

function filterSpecs(only) {
	if (!only) return COMPANION_CLIS;
	const wanted = new Set(
		(Array.isArray(only) ? only : String(only).split(","))
			.map((s) => s.trim().toLowerCase())
			.filter(Boolean),
	);
	if (!wanted.size) return COMPANION_CLIS;
	return COMPANION_CLIS.filter((c) => wanted.has(c.id));
}

function checkCompanions(opts = {}) {
	const checkCmd = opts.checkCmd || defaultCheckCmd;
	const specs = filterSpecs(opts.only);
	const items = specs.map((spec) => {
		const res = spec.detect(checkCmd);
		return {
			id: spec.id,
			name: spec.name,
			description: spec.description,
			installed: Boolean(res && res.ok),
			version: res && res.ok ? res.version : null,
		};
	});
	const installed = items.filter((i) => i.installed).map((i) => i.id);
	const missing = items.filter((i) => !i.installed).map((i) => i.id);
	return {
		ok: missing.length === 0,
		installed,
		missing,
		items,
	};
}

function pickInstaller(spec, platform, hasBin) {
	const candidates = spec.installCandidates(platform);
	for (const c of candidates) {
		if (hasBin(c.mgr)) return c;
	}
	return null;
}

function installCompanions(opts = {}) {
	const checkCmd = opts.checkCmd || defaultCheckCmd;
	const hasBin = opts.hasBin || defaultHasBin;
	const exec = opts.exec || defaultExec;
	const platform = opts.platform || process.platform;
	const dryRun = Boolean(opts.dryRun);
	const specs = filterSpecs(opts.only);

	const results = [];
	for (const spec of specs) {
		const detected = spec.detect(checkCmd);
		if (detected && detected.ok) {
			results.push({
				id: spec.id,
				status: "already-installed",
				version: detected.version,
				command: null,
				error: null,
			});
			continue;
		}

		const plan = pickInstaller(spec, platform, hasBin);
		if (!plan) {
			results.push({
				id: spec.id,
				status: "no-installer",
				version: null,
				command: null,
				error: `No supported package manager found for ${spec.id}`,
			});
			continue;
		}

		const cmdStr = [plan.cmd, ...plan.args].join(" ");
		if (dryRun) {
			results.push({
				id: spec.id,
				status: "would-install",
				version: null,
				command: cmdStr,
				error: null,
			});
			continue;
		}

		const run = exec(plan.cmd, plan.args);
		if (run.ok) {
			const post = spec.detect(checkCmd);
			results.push({
				id: spec.id,
				status: "installed",
				version: post && post.ok ? post.version : "installed",
				command: cmdStr,
				error: null,
			});
		} else {
			results.push({
				id: spec.id,
				status: "failed",
				version: null,
				command: cmdStr,
				error: run.error || run.stderr || `exit ${run.status}`,
			});
		}
	}

	const failed = results.filter(
		(r) => r.status === "failed" || r.status === "no-installer",
	);
	return {
		ok: failed.length === 0,
		dryRun,
		platform,
		results,
	};
}

function formatBootstrap(report) {
	const lines = [
		`shadibrain bootstrap installer${report.dryRun ? " (dry-run)" : ""}:`,
	];
	for (const r of report.results) {
		if (r.status === "already-installed") {
			lines.push(`  [ok]      ${r.id} (${r.version})`);
		} else if (r.status === "installed") {
			lines.push(`  [added]   ${r.id} (${r.version}) via: ${r.command}`);
		} else if (r.status === "would-install") {
			lines.push(`  [plan]    ${r.id} -> ${r.command}`);
		} else if (r.status === "no-installer") {
			lines.push(`  [skip]    ${r.id}: ${r.error}`);
		} else {
			lines.push(`  [failed]  ${r.id} via ${r.command}: ${r.error}`);
		}
	}
	return lines.join("\n");
}

module.exports = {
	COMPANION_CLIS,
	checkCompanions,
	installCompanions,
	formatBootstrap,
};
