#!/usr/bin/env node
// shadibrain standalone Bash Firewall hook registrar (`src/guards/bash-guard-register.js`).
// Registers (or with --undo, unregisters) the bash-guard PreToolUse hook in a Claude Code
// settings.json file. Idempotent, strict UTF-8 & JSON shape validation, preserves all other
// keys and hooks in order, follows symlinks, and writes atomic temp -> backup -> rename.
// Zero runtime dependencies.

const fs = require("fs");
const path = require("path");

// Matches `bash-guard.js` as a path end (case-insensitive), rejecting look-alikes like
// `old-bash-guard.js.copy`, `not-bash-guard.js`, `bash-guard.json`, or `bash-guard.jsx`.
const GUARD_NAME = /(^|[\\/"'\s])bash-guard\.js(?=["'\s;&|]|$)/i;

function defaultGuardScript() {
	return path.resolve(__dirname, "bash-guard.js").replace(/\\/g, "/");
}

function buildEntry(guardScript = defaultGuardScript()) {
	const normalized = String(guardScript).replace(/\\/g, "/");
	return {
		matcher: "Bash|PowerShell",
		hooks: [{ type: "command", command: `node "${normalized}"` }],
	};
}

const isGuardHook = (h) =>
	Boolean(h) && typeof h.command === "string" && GUARD_NAME.test(h.command);
const isGuardGroup = (g) =>
	Boolean(g) && Array.isArray(g.hooks) && g.hooks.some(isGuardHook);
const hasGuard = (groups) => groups.some(isGuardGroup);

class UserError extends Error {}

function readSettings(file) {
	let raw;
	try {
		// fatal: reject invalid UTF-8 bytes instead of replacing with U+FFFD.
		// Leading UTF-8 BOM is stripped automatically so output has no BOM.
		raw = new TextDecoder("utf-8", { fatal: true }).decode(
			fs.readFileSync(file),
		);
	} catch (e) {
		if (e instanceof TypeError) {
			throw new UserError(`${file} is not valid UTF-8, nothing changed`);
		}
		throw new UserError(`cannot read ${file}: ${e.message}`);
	}

	let settings;
	try {
		settings = JSON.parse(raw);
	} catch (e) {
		throw new UserError(
			`${file} is not valid JSON, nothing changed: ${e.message}`,
		);
	}
	if (
		settings === null ||
		typeof settings !== "object" ||
		Array.isArray(settings)
	) {
		throw new UserError(
			`${file}: top level is not a JSON object, nothing changed`,
		);
	}
	if (
		settings.hooks !== undefined &&
		(settings.hooks === null ||
			typeof settings.hooks !== "object" ||
			Array.isArray(settings.hooks))
	) {
		throw new UserError(`${file}: "hooks" is not an object, nothing changed`);
	}
	const pre = settings.hooks && settings.hooks.PreToolUse;
	if (pre !== undefined && !Array.isArray(pre)) {
		throw new UserError(
			`${file}: "hooks.PreToolUse" is not an array, nothing changed`,
		);
	}
	return settings;
}

function addGuard(settings, guardScript = defaultGuardScript()) {
	settings.hooks = settings.hooks || {};
	const groups = (settings.hooks.PreToolUse = settings.hooks.PreToolUse || []);
	if (hasGuard(groups)) return false;
	groups.push(buildEntry(guardScript));
	return true;
}

function removeGuard(settings) {
	const groups = settings.hooks && settings.hooks.PreToolUse;
	if (!groups || !hasGuard(groups)) return false;
	const kept = [];
	for (const g of groups) {
		if (!isGuardGroup(g)) {
			kept.push(g);
			continue;
		}
		const rest = g.hooks.filter((h) => !isGuardHook(h));
		if (rest.length) kept.push({ ...g, hooks: rest });
	}
	if (kept.length) settings.hooks.PreToolUse = kept;
	else delete settings.hooks.PreToolUse;
	return true;
}

// Order: temp file -> backup -> rename. A failed temp write never clobbers an older backup.
function writeAtomic(file, text, backup) {
	JSON.parse(text);
	const tmp = path.join(
		path.dirname(file),
		`.${path.basename(file)}.tmp-bashguard-${process.pid}`,
	);
	const cleanTmp = () => {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			// Best effort
		}
	};

	try {
		fs.writeFileSync(tmp, text);
	} catch (e) {
		cleanTmp();
		throw new UserError(`write failed, original file kept: ${e.message}`);
	}
	try {
		fs.copyFileSync(file, backup);
	} catch (e) {
		cleanTmp();
		throw new UserError(`backup failed, nothing changed: ${e.message}`);
	}
	try {
		fs.renameSync(tmp, file);
	} catch (e) {
		cleanTmp();
		throw new UserError(`write failed, original file kept: ${e.message}`);
	}
}

function registerBashGuard(settingsPath, opts = {}) {
	const undo = Boolean(opts.undo);
	const guardScript = opts.guardScript || defaultGuardScript();
	let file;
	try {
		// Resolve symlinks so rename updates target while preserving the symlink itself.
		file = fs.realpathSync(path.resolve(settingsPath));
	} catch (e) {
		throw new UserError(`cannot read ${settingsPath}: ${e.message}`);
	}

	const settings = readSettings(file);
	const changed = undo
		? removeGuard(settings)
		: addGuard(settings, guardScript);
	if (!changed) {
		const existingGroup = undo
			? undefined
			: settings.hooks.PreToolUse.find(isGuardGroup);
		const matcher = existingGroup ? existingGroup.matcher : undefined;
		return {
			changed: false,
			undo,
			file,
			matcher,
			message: undo
				? "bash-guard is not registered, nothing changed"
				: `bash-guard already registered (matcher: ${matcher === undefined ? "(none)" : JSON.stringify(matcher)}), nothing changed`,
		};
	}

	try {
		fs.accessSync(file, fs.constants.W_OK);
	} catch {
		throw new UserError(`${file} is read-only (not writable), nothing changed`);
	}

	const backup = `${file}.bak-bashguard`;
	writeAtomic(file, `${JSON.stringify(settings, null, 2)}\n`, backup);
	return {
		changed: true,
		undo,
		file,
		backup,
		message: `${undo ? "removed" : "added"} bash-guard hook in ${file}; backup: ${backup}`,
	};
}

function main(argv = process.argv.slice(2)) {
	let undo = false;
	let guardScript;
	const files = [];
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--undo") undo = true;
		else if (a === "--guard" && argv[i + 1]) guardScript = argv[++i];
		else files.push(a);
	}
	if (files.length !== 1) {
		console.error(
			"usage: node bash-guard-register.js <settings.json path> [--undo] [--guard <path>]",
		);
		return 2;
	}
	const res = registerBashGuard(files[0], { undo, guardScript });
	console.log(res.message);
	return 0;
}

if (require.main === module) {
	try {
		process.exitCode = main(process.argv.slice(2));
	} catch (e) {
		if (!(e instanceof UserError)) throw e;
		console.error(e.message);
		process.exitCode = 1;
	}
}

module.exports = {
	GUARD_NAME,
	UserError,
	defaultGuardScript,
	buildEntry,
	isGuardHook,
	isGuardGroup,
	hasGuard,
	readSettings,
	addGuard,
	removeGuard,
	writeAtomic,
	registerBashGuard,
	main,
};
