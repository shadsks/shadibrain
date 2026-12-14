#!/usr/bin/env node

// shadibrain Legacy claude-mem Conflict Detector & Safe Cleanup Helper.
// Cross-platform (Windows, macOS, Linux) zero-dependency replacement for ad-hoc
// settings-disabler and legacy artifact cleanup scripts.
//
// Capabilities:
//   1. disableClaudeMem(settingsPath, { check }): safely removes claude-mem@thedotmack
//      (and extraKnownMarketplaces.thedotmack only if unused by other plugins),
//      writing an atomic backup and preserving all unrelated settings.
//   2. detectLegacyConflicts(opts): fail-closed TCP port probe + filesystem inventory.
//   3. cleanupLegacyArtifacts(opts): enforces port-free, unknown-file, and archive gates
//      before copying user-path.bak (never overwriting) and removing legacy directories.

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { claudeDir } = require("./config");
const {
	LEGACY_PORT_DEFAULT,
	PROBE_TIMEOUT_MS,
	portProbe,
} = require("./doctor");
const { atomicWrite } = require("./lib");

const CLAUDE_MEM_PLUGIN = "claude-mem@thedotmack";
const CLAUDE_MEM_MARKETPLACE = "thedotmack";
const MARKETPLACE_SUFFIX = `@${CLAUDE_MEM_MARKETPLACE}`;

function timestampSlug(date = new Date()) {
	const p = (n) => String(n).padStart(2, "0");
	return (
		`${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}` +
		`T${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}Z`
	);
}

function uniquePath(dir, stem, ext) {
	const base = path.join(dir, `${stem}${ext}`);
	if (!fs.existsSync(base)) return base;
	for (let i = 1; i < 1000; i++) {
		const candidate = path.join(dir, `${stem}-${i}${ext}`);
		if (!fs.existsSync(candidate)) return candidate;
	}
	return path.join(dir, `${stem}-${process.pid}-${Date.now()}${ext}`);
}

function inspectSettingsConflicts(settingsObj) {
	const cfg =
		settingsObj &&
		typeof settingsObj === "object" &&
		!Array.isArray(settingsObj)
			? settingsObj
			: {};
	const enabled =
		cfg.enabledPlugins &&
		typeof cfg.enabledPlugins === "object" &&
		!Array.isArray(cfg.enabledPlugins)
			? cfg.enabledPlugins
			: {};
	const markets =
		cfg.extraKnownMarketplaces &&
		typeof cfg.extraKnownMarketplaces === "object" &&
		!Array.isArray(cfg.extraKnownMarketplaces)
			? cfg.extraKnownMarketplaces
			: {};

	const hasPlugin = Object.hasOwn(enabled, CLAUDE_MEM_PLUGIN);
	const otherMarketplacePlugins = Object.keys(enabled).filter(
		(k) => k !== CLAUDE_MEM_PLUGIN && k.endsWith(MARKETPLACE_SUFFIX),
	);
	const hasMarketplace = Object.hasOwn(markets, CLAUDE_MEM_MARKETPLACE);
	const removeMarketplace =
		hasMarketplace && otherMarketplacePlugins.length === 0;

	const pending = [];
	if (hasPlugin) pending.push(`enabledPlugins.${CLAUDE_MEM_PLUGIN}`);
	if (removeMarketplace) {
		pending.push(`extraKnownMarketplaces.${CLAUDE_MEM_MARKETPLACE}`);
	}

	return {
		hasPlugin,
		hasMarketplace,
		otherMarketplacePlugins,
		removeMarketplace,
		pending,
	};
}

function disableClaudeMem(settingsPath, opts = {}) {
	const target = path.resolve(
		settingsPath || path.join(claudeDir(), "settings.json"),
	);
	if (!fs.existsSync(target)) {
		return {
			ok: true,
			status: 0,
			clean: true,
			pending: [],
			removed: [],
			backupPath: null,
			messages: [`clean: ${target} does not exist`],
		};
	}

	const raw = fs.readFileSync(target, "utf8");
	let parsed;
	try {
		parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
	} catch (err) {
		return {
			ok: false,
			status: 2,
			clean: false,
			pending: [],
			removed: [],
			backupPath: null,
			error: `invalid JSON in ${target}: ${err.message}`,
			messages: [`error: invalid JSON in ${target}: ${err.message}`],
		};
	}

	const audit = inspectSettingsConflicts(parsed);
	if (audit.pending.length === 0) {
		return {
			ok: true,
			status: 0,
			clean: true,
			pending: [],
			removed: [],
			backupPath: null,
			messages: [`clean: no claude-mem entries in ${target}`],
		};
	}

	if (opts.check) {
		return {
			ok: false,
			status: 1,
			clean: false,
			check: true,
			pending: audit.pending,
			removed: [],
			backupPath: null,
			messages: audit.pending.map((item) => `would remove ${item}`),
		};
	}

	const dir = path.dirname(target);
	const base = path.basename(target);
	const backupPath = uniquePath(
		dir,
		`${base}.bak-claude-mem-${timestampSlug()}`,
		"",
	);
	fs.writeFileSync(backupPath, raw);

	const next = structuredClone(parsed);
	if (audit.hasPlugin && next.enabledPlugins) {
		delete next.enabledPlugins[CLAUDE_MEM_PLUGIN];
	}
	if (audit.removeMarketplace && next.extraKnownMarketplaces) {
		delete next.extraKnownMarketplaces[CLAUDE_MEM_MARKETPLACE];
	}
	atomicWrite(target, `${JSON.stringify(next, null, 2)}\n`);

	return {
		ok: true,
		status: 0,
		clean: false,
		pending: [],
		removed: audit.pending,
		backupPath,
		messages: [
			`backup: ${backupPath}`,
			...audit.pending.map((item) => `removed ${item}`),
		],
	};
}

function listFilesRecursive(dir) {
	if (!fs.existsSync(dir)) return [];
	const files = [];
	const stack = [dir];
	while (stack.length > 0) {
		const cur = stack.pop();
		for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
			const full = path.join(cur, entry.name);
			if (entry.isDirectory()) stack.push(full);
			else files.push(full);
		}
	}
	return files;
}

function resolveLegacyPaths(opts = {}) {
	const root = path.resolve(opts.root || os.homedir());
	const baseClaude = path.resolve(opts.claudeDir || path.join(root, ".claude"));
	return {
		root,
		claudeDir: baseClaude,
		settingsPath: path.resolve(
			opts.settingsPath || path.join(baseClaude, "settings.json"),
		),
		dbDir: path.resolve(opts.dbDir || path.join(root, ".claude-mem")),
		appDataDir: path.resolve(
			opts.appDataDir || path.join(root, "AppData", "Local", "claude-mem"),
		),
		pluginCacheDir: path.resolve(
			opts.pluginCacheDir ||
				path.join(baseClaude, "plugins", "cache", CLAUDE_MEM_MARKETPLACE),
		),
		backupDir: path.resolve(
			opts.backupDir ||
				path.join(baseClaude, "shadibrain", "backups", "legacy-cleanup"),
		),
	};
}

function isValidPort(port) {
	return Number.isInteger(port) && port >= 1 && port <= 65535;
}

async function detectLegacyConflicts(opts = {}) {
	const paths = resolveLegacyPaths(opts);
	const rawPort =
		opts.port !== undefined
			? Number(opts.port)
			: Number(process.env.SHADIBRAIN_LEGACY_PORT) || LEGACY_PORT_DEFAULT;

	const portState = isValidPort(rawPort)
		? await portProbe(rawPort, opts.timeoutMs || PROBE_TIMEOUT_MS, opts.connect)
		: "EINVAL";

	const hasDbDir = fs.existsSync(paths.dbDir);
	const dbFilePath = path.join(paths.dbDir, "claude-mem.db");
	const hasDbFile = fs.existsSync(dbFilePath);
	const dbDirFiles = hasDbDir ? listFilesRecursive(paths.dbDir) : [];
	const hasAppData = fs.existsSync(paths.appDataDir);
	const userPathBak = path.join(paths.appDataDir, "user-path.bak");
	const hasUserPathBak = fs.existsSync(userPathBak);
	const hasPluginCache = fs.existsSync(paths.pluginCacheDir);

	let settingsAudit = null;
	if (fs.existsSync(paths.settingsPath)) {
		try {
			const parsed = JSON.parse(
				fs.readFileSync(paths.settingsPath, "utf8").replace(/^\uFEFF/, ""),
			);
			settingsAudit = inspectSettingsConflicts(parsed);
		} catch (err) {
			settingsAudit = { error: err.message, pending: [] };
		}
	}

	return {
		port: rawPort,
		portState,
		portFree: portState === "refused",
		paths,
		dbFilePath,
		userPathBak,
		hasDbDir,
		hasDbFile,
		dbDirFileCount: dbDirFiles.length,
		hasAppData,
		hasUserPathBak,
		hasPluginCache,
		settingsAudit,
	};
}

function copyPreservingExisting(src, destDir, fileName = "user-path.bak") {
	fs.mkdirSync(destDir, { recursive: true });
	const primary = path.join(destDir, fileName);
	if (!fs.existsSync(primary)) {
		fs.copyFileSync(src, primary);
		return primary;
	}
	const ext = path.extname(fileName);
	const stem = path.basename(fileName, ext);
	const alt = uniquePath(destDir, `${stem}-${timestampSlug()}`, ext);
	fs.copyFileSync(src, alt);
	return alt;
}

function defaultArchiveDb(dbFilePath, backupDir, importerScript, pythonBin) {
	if (importerScript && fs.existsSync(importerScript)) {
		const outDir = path.join(backupDir, `import-${timestampSlug()}`);
		const r = spawnSync(
			pythonBin || (process.platform === "win32" ? "python" : "python3"),
			[importerScript, "--db", dbFilePath, "--out", outDir],
			{ encoding: "utf8", timeout: 60000, windowsHide: true },
		);
		if (r.error || r.status !== 0) {
			return {
				ok: false,
				error: `importer failed (exit ${r.status}): ${(r.stderr || r.stdout || "").trim()}`,
			};
		}
	}
	fs.mkdirSync(backupDir, { recursive: true });
	const archivePath = uniquePath(
		backupDir,
		`claude-mem-final-${timestampSlug()}`,
		".db",
	);
	fs.copyFileSync(dbFilePath, archivePath);
	const sha256 = crypto
		.createHash("sha256")
		.update(fs.readFileSync(archivePath))
		.digest("hex");
	fs.writeFileSync(
		`${archivePath}.sha256`,
		`${sha256}  ${path.basename(archivePath)}\n`,
	);
	return { ok: true, archivePath, sha256 };
}

async function cleanupLegacyArtifacts(opts = {}) {
	const conflict = await detectLegacyConflicts(opts);
	const logs = [];

	// Gate 1: fail-closed port probe.
	if (conflict.portState === "open") {
		const msg = `STOP: something listens on port ${conflict.port}`;
		return {
			ok: false,
			code: 1,
			stopped: true,
			reason: msg,
			logs: [msg],
			conflict,
		};
	}
	if (!conflict.portFree) {
		const msg = `STOP: cannot confirm port ${conflict.port} is free (${conflict.portState})`;
		return {
			ok: false,
			code: 1,
			stopped: true,
			reason: msg,
			logs: [msg],
			conflict,
		};
	}

	// Gate 2: refuse to delete .claude-mem when it contains unknown files without claude-mem.db.
	if (conflict.hasDbDir && !conflict.hasDbFile && conflict.dbDirFileCount > 0) {
		const msg = `STOP: ${conflict.paths.dbDir} holds ${conflict.dbDirFileCount} file(s) but no claude-mem.db`;
		return {
			ok: false,
			code: 1,
			stopped: true,
			reason: msg,
			logs: [msg],
			conflict,
		};
	}

	const deleteTargets = [
		conflict.paths.dbDir,
		conflict.paths.appDataDir,
		conflict.paths.pluginCacheDir,
	].filter((p) => fs.existsSync(p));

	if (opts.check) {
		if (!conflict.hasDbFile) {
			logs.push("re-archive skipped (no claude-mem.db)");
		} else {
			logs.push(`would re-archive: ${conflict.dbFilePath}`);
		}
		if (conflict.hasUserPathBak) {
			logs.push(
				`would copy user-path.bak -> ${path.join(conflict.paths.backupDir, "user-path.bak")}`,
			);
		}
		for (const target of deleteTargets) {
			logs.push(`would delete: ${target}`);
		}
		return {
			ok: true,
			code: 0,
			stopped: false,
			check: true,
			wouldCopy: conflict.hasUserPathBak ? [conflict.userPathBak] : [],
			wouldDelete: deleteTargets,
			logs,
			conflict,
		};
	}

	// Gate 3: archive claude-mem.db before removing any files.
	let rearchive = { skipped: true };
	if (conflict.hasDbFile) {
		const res =
			typeof opts.rearchive === "function"
				? await opts.rearchive({
						dbFilePath: conflict.dbFilePath,
						backupDir: conflict.paths.backupDir,
						paths: conflict.paths,
					})
				: defaultArchiveDb(
						conflict.dbFilePath,
						conflict.paths.backupDir,
						opts.importerScript,
						opts.pythonBin,
					);
		if (!res || !res.ok) {
			const msg = `STOP: re-archive failed (${(res && res.error) || "unknown error"})`;
			return {
				ok: false,
				code: 1,
				stopped: true,
				reason: msg,
				logs: [...logs, msg],
				conflict,
			};
		}
		rearchive = res;
		logs.push(
			`re-archive ok: ${res.archivePath || conflict.dbFilePath} sha256 ${res.sha256 || "ok"}`,
		);
	} else {
		logs.push("re-archive skipped (no claude-mem.db)");
	}

	// Preserve user-path.bak without ever overwriting an existing copy.
	let copied = null;
	if (conflict.hasUserPathBak) {
		copied = copyPreservingExisting(
			conflict.userPathBak,
			conflict.paths.backupDir,
			"user-path.bak",
		);
		logs.push(`copied user-path.bak -> ${copied}`);
	}

	// Delete confirmed legacy targets.
	const deleted = [];
	for (const target of deleteTargets) {
		fs.rmSync(target, { recursive: true, force: true });
		deleted.push(target);
		logs.push(`deleted: ${target}`);
	}

	return {
		ok: true,
		code: 0,
		stopped: false,
		check: false,
		rearchive,
		copied,
		deleted,
		logs,
		conflict,
	};
}

function parseCliArgs(argv) {
	const flags = {};
	for (let i = 0; i < argv.length; i++) {
		const tok = argv[i];
		if (!tok.startsWith("--")) continue;
		const key = tok.slice(2);
		const next = argv[i + 1];
		if (!next || next.startsWith("--")) {
			flags[key] = true;
		} else {
			flags[key] = next;
			i++;
		}
	}
	return flags;
}

async function runCli(argv = process.argv.slice(2)) {
	const flags = parseCliArgs(argv);
	const check = Boolean(flags.check);

	if (flags["disable-settings"] || flags.file) {
		const res = disableClaudeMem(flags.file, { check });
		for (const line of res.messages) {
			if (res.status === 2) process.stderr.write(`${line}\n`);
			else process.stdout.write(`${line}\n`);
		}
		return res.status;
	}

	const res = await cleanupLegacyArtifacts({
		root: flags.root,
		claudeDir: flags["claude-dir"],
		backupDir: flags["backup-dir"],
		port: flags.port !== undefined ? Number(flags.port) : undefined,
		importerScript: flags.importer,
		check,
	});
	for (const line of res.logs) {
		if (res.code !== 0) process.stderr.write(`${line}\n`);
		else process.stdout.write(`${line}\n`);
	}
	return res.code;
}

module.exports = {
	CLAUDE_MEM_PLUGIN,
	CLAUDE_MEM_MARKETPLACE,
	inspectSettingsConflicts,
	disableClaudeMem,
	resolveLegacyPaths,
	detectLegacyConflicts,
	copyPreservingExisting,
	cleanupLegacyArtifacts,
	runCli,
};

if (require.main === module) {
	runCli()
		.then((code) => {
			process.exitCode = code;
		})
		.catch((err) => {
			process.stderr.write(`shadibrain legacy-cleanup error: ${err.message}\n`);
			process.exitCode = 1;
		});
}
