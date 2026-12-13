#!/usr/bin/env node
// shadibrain cross-platform migration runner (`src/core/migrate.js`).
// Invokes tools/migrate/brain_swap_import.py in isolated mode (-I) using the
// configured Python 3.11+ binary, forwarding vault/archive/dry-run/manifest flags.
// Zero runtime dependencies.

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { loadConfig } = require("./config");

const IMPORTER_SCRIPT = path.resolve(
	__dirname,
	"..",
	"..",
	"tools",
	"migrate",
	"brain_swap_import.py",
);

function resolvePythonBin(cfg) {
	if (cfg && cfg.boosters && cfg.boosters.pythonBin) {
		return cfg.boosters.pythonBin;
	}
	return process.platform === "win32" ? "python" : "python3";
}

function buildImporterArgs(opts = {}) {
	const args = ["-I", IMPORTER_SCRIPT];
	if (opts.vault) args.push("--vault", path.resolve(opts.vault));
	if (opts.dbDir) args.push("--db-dir", path.resolve(opts.dbDir));
	if (opts.archive) args.push("--archive", path.resolve(opts.archive));
	if (opts.mem0Json) args.push("--mem0-json", path.resolve(opts.mem0Json));
	if (opts.mem0FromArchive) {
		args.push("--mem0-from-archive", path.resolve(opts.mem0FromArchive));
	}
	if (opts.userId) args.push("--user-id", String(opts.userId));
	if (opts.manifestOut) {
		args.push("--manifest-out", path.resolve(opts.manifestOut));
	}
	if (opts.dryRun) args.push("--dry-run");
	if (opts.force) args.push("--force");
	if (opts.final) args.push("--final");
	if (opts.keepTemp) args.push("--keep-temp");
	if (opts.verifyLive) args.push("--verify-live");
	return args;
}

function runMigrate(rawArgs = [], opts = {}) {
	if (!fs.existsSync(IMPORTER_SCRIPT)) {
		return {
			ok: false,
			status: 1,
			error: `migration importer not found: ${IMPORTER_SCRIPT}`,
		};
	}
	const cfg = opts.config || loadConfig();
	const py = opts.pythonBin || resolvePythonBin(cfg);
	const args =
		Array.isArray(rawArgs) && rawArgs.length > 0
			? ["-I", IMPORTER_SCRIPT, ...rawArgs]
			: buildImporterArgs(opts);

	const res = spawnSync(py, args, {
		cwd: opts.cwd || process.cwd(),
		env: { ...process.env, PYTHONUTF8: "1", ...(opts.env || {}) },
		encoding: "utf8",
		stdio: opts.inheritStdio ? "inherit" : "pipe",
		windowsHide: true,
	});

	if (res.error) {
		return {
			ok: false,
			status: 1,
			error: `failed to spawn ${py}: ${res.error.message}`,
			stdout: "",
			stderr: res.error.message,
		};
	}

	let parsed = null;
	if (!opts.inheritStdio && res.stdout) {
		try {
			parsed = JSON.parse(res.stdout);
		} catch {
			parsed = null;
		}
	}

	return {
		ok: res.status === 0,
		status: res.status ?? 1,
		stdout: res.stdout || "",
		stderr: res.stderr || "",
		report: parsed,
	};
}

module.exports = {
	IMPORTER_SCRIPT,
	resolvePythonBin,
	buildImporterArgs,
	runMigrate,
};
