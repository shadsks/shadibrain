#!/usr/bin/env node

// ShadiBrain AEP Runtime Mode Switcher (zero runtime dependencies).
// Switches persisted AEP enforcement mode between `enforce`, `audit`, and `off`
// in `<aepDir>/mode.json`. Explicit `SHADIBRAIN_AEP_MODE` env overrides disk state.
//
// Usage:
//   node src/aep/aep-switch.js <enforce|audit|off|status> [--aep-dir DIR] [--reason "..."] [--json]

const fs = require("fs");
const path = require("path");

const { VALID_MODES, resolveAepDir } = require("./aep-admit");

function modeFilePath(aepDir) {
	return path.join(resolveAepDir(aepDir), "mode.json");
}

function getMode(opts = {}) {
	const filePath = opts.modePath || modeFilePath(opts.aepDir);
	const envRaw = String(process.env.SHADIBRAIN_AEP_MODE || "").trim().toLowerCase();
	const envOverride = VALID_MODES.has(envRaw) ? envRaw : null;

	let persisted = null;
	if (fs.existsSync(filePath)) {
		try {
			const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
			if (data && VALID_MODES.has(data.mode)) {
				persisted = data;
			}
		} catch {
			// Ignore corrupt mode.json; fall back to fail-closed default
		}
	}

	const effectiveMode = envOverride || (persisted ? persisted.mode : "enforce");
	return {
		mode: effectiveMode,
		source: envOverride ? "env" : persisted ? "file" : "default",
		modePath: filePath,
		updatedAt: persisted?.updatedAt || null,
		reason: persisted?.reason || null,
	};
}

function setMode(mode, opts = {}) {
	const normalized = String(mode || "").trim().toLowerCase();
	if (!VALID_MODES.has(normalized)) {
		throw new Error(`invalid AEP mode '${mode}' (expected enforce, audit, or off)`);
	}
	const filePath = opts.modePath || modeFilePath(opts.aepDir);
	const prev = getMode({ aepDir: opts.aepDir, modePath: filePath });
	const payload = {
		schemaVersion: 1,
		mode: normalized,
		previousMode: prev.mode,
		updatedAt: new Date().toISOString(),
		reason: String(opts.reason || "operator switch").slice(0, 200),
	};
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
	fs.renameSync(tmp, filePath);
	return { ok: true, modePath: filePath, ...payload };
}

function main(argv = process.argv.slice(2)) {
	const sub = (argv[0] || "status").trim().toLowerCase();
	const flags = {};
	for (let i = 1; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === "--json") {
			flags.json = true;
		} else if (a.startsWith("--") && argv[i + 1]) {
			flags[a.slice(2)] = argv[++i];
		}
	}

	const aepDir = flags["aep-dir"];
	const res =
		sub === "status"
			? getMode({ aepDir })
			: setMode(sub, { aepDir, reason: flags.reason });

	if (flags.json) {
		process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
	} else if (sub === "status") {
		process.stdout.write(`aep mode: ${res.mode} (source=${res.source})\n`);
	} else {
		process.stdout.write(`aep mode switched: ${res.previousMode} -> ${res.mode}\n`);
	}
	return res;
}

module.exports = {
	modeFilePath,
	getMode,
	setMode,
	main,
};

if (require.main === module) {
	try {
		main();
	} catch (err) {
		process.stderr.write(`aep-switch: ${err.message}\n`);
		process.exit(1);
	}
}
