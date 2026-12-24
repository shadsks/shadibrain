#!/usr/bin/env node

// ShadiBrain AEP Scoped Temporary Capability Grant Manager (zero runtime dependencies).
// Manages time-bounded tool capability grants in `<aepDir>/grants.json` so operators
// can grant a tool temporarily (e.g. 15m, 1h, 300s) without editing `tools.txt` permanently.
//
// Usage:
//   node src/aep/aep-allow.js grant <ToolName> [--ttl 15m] [--reason "..."] [--aep-dir DIR] [--json]
//   node src/aep/aep-allow.js revoke <ToolName> [--aep-dir DIR] [--json]
//   node src/aep/aep-allow.js list [--all] [--aep-dir DIR] [--json]
//   node src/aep/aep-allow.js prune [--aep-dir DIR] [--json]

const fs = require("fs");
const path = require("path");

const { TOOL_RE } = require("./aep-build-policy");
const { resolveAepDir } = require("./aep-admit");

const DEFAULT_TTL_MS = 15 * 60 * 1000;
const MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function parseDurationMs(raw) {
	if (raw == null || raw === "") return DEFAULT_TTL_MS;
	if (typeof raw === "number") {
		if (!Number.isFinite(raw) || raw <= 0 || raw > MAX_TTL_MS) {
			throw new Error(`invalid TTL ms: ${raw}`);
		}
		return Math.round(raw);
	}
	const s = String(raw).trim().toLowerCase();
	const m = /^(\d+)(ms|s|m|h|d)?$/.exec(s);
	if (!m) {
		throw new Error(`invalid TTL duration '${raw}' (use e.g. 30s, 15m, 1h, 1d)`);
	}
	const n = Number.parseInt(m[1], 10);
	const unit = m[2] || "s";
	const mult = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 }[unit];
	const ms = n * mult;
	if (ms <= 0 || ms > MAX_TTL_MS) {
		throw new Error(`TTL out of bounds (must be >0 and <=7d): ${raw}`);
	}
	return ms;
}

function grantsFilePath(aepDir) {
	return path.join(resolveAepDir(aepDir), "grants.json");
}

function readGrantsFile(filePath) {
	if (!fs.existsSync(filePath)) return [];
	try {
		const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
		return Array.isArray(parsed?.grants) ? parsed.grants : [];
	} catch {
		return [];
	}
}

function writeGrantsFile(filePath, grants) {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(
		tmp,
		`${JSON.stringify({ schemaVersion: 1, updatedAt: new Date().toISOString(), grants }, null, 2)}\n`,
		"utf8",
	);
	fs.renameSync(tmp, filePath);
}

function grantTool(tool, opts = {}) {
	if (typeof tool !== "string" || !TOOL_RE.test(tool)) {
		throw new Error(`invalid tool name: '${tool}'`);
	}
	const nowMs = typeof opts.nowMs === "number" ? opts.nowMs : Date.now();
	const ttlMs = parseDurationMs(opts.ttl ?? opts.ttlMs ?? DEFAULT_TTL_MS);
	const filePath = opts.grantsPath || grantsFilePath(opts.aepDir);

	const existing = readGrantsFile(filePath).filter(
		(g) => g && g.tool !== tool && (typeof g.expiresAt !== "number" || g.expiresAt > nowMs),
	);
	const entry = {
		tool,
		action: `claude:${tool}`,
		grantedAt: nowMs,
		expiresAt: nowMs + ttlMs,
		ttlMs,
		reason: String(opts.reason || "temporary operator grant").slice(0, 200),
	};
	existing.push(entry);
	writeGrantsFile(filePath, existing);
	return { ok: true, grantsPath: filePath, grant: entry };
}

function revokeTool(tool, opts = {}) {
	const filePath = opts.grantsPath || grantsFilePath(opts.aepDir);
	const existing = readGrantsFile(filePath);
	const next = existing.filter((g) => g && g.tool !== tool);
	const removed = existing.length - next.length;
	if (removed > 0) writeGrantsFile(filePath, next);
	return { ok: true, grantsPath: filePath, tool, removed };
}

function listGrants(opts = {}) {
	const nowMs = typeof opts.nowMs === "number" ? opts.nowMs : Date.now();
	const filePath = opts.grantsPath || grantsFilePath(opts.aepDir);
	const rows = readGrantsFile(filePath).map((g) => ({
		...g,
		active: typeof g.expiresAt !== "number" || g.expiresAt > nowMs,
		remainingMs: typeof g.expiresAt === "number" ? Math.max(0, g.expiresAt - nowMs) : null,
	}));
	const filtered = opts.includeExpired ? rows : rows.filter((r) => r.active);
	return { grantsPath: filePath, count: filtered.length, grants: filtered };
}

function pruneGrants(opts = {}) {
	const nowMs = typeof opts.nowMs === "number" ? opts.nowMs : Date.now();
	const filePath = opts.grantsPath || grantsFilePath(opts.aepDir);
	const existing = readGrantsFile(filePath);
	const active = existing.filter(
		(g) => g && (typeof g.expiresAt !== "number" || g.expiresAt > nowMs),
	);
	const pruned = existing.length - active.length;
	if (pruned > 0) writeGrantsFile(filePath, active);
	return { ok: true, grantsPath: filePath, pruned, remaining: active.length };
}

function main(argv = process.argv.slice(2)) {
	const sub = argv[0];
	const pos = [];
	const flags = {};
	for (let i = 1; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === "--json" || a === "--all") {
			flags[a.slice(2)] = true;
		} else if (a.startsWith("--") && argv[i + 1]) {
			flags[a.slice(2)] = argv[++i];
		} else {
			pos.push(a);
		}
	}

	const aepDir = flags["aep-dir"];
	let res;
	if (sub === "grant") {
		if (!pos[0]) throw new Error("usage: aep-allow grant <ToolName> [--ttl 15m] [--reason '...']");
		res = grantTool(pos[0], { ttl: flags.ttl, reason: flags.reason, aepDir });
	} else if (sub === "revoke") {
		if (!pos[0]) throw new Error("usage: aep-allow revoke <ToolName>");
		res = revokeTool(pos[0], { aepDir });
	} else if (sub === "list") {
		res = listGrants({ includeExpired: Boolean(flags.all), aepDir });
	} else if (sub === "prune") {
		res = pruneGrants({ aepDir });
	} else if (sub && !sub.startsWith("-")) {
		// Shorthand: `aep-allow <ToolName> [--ttl 15m]`
		res = grantTool(sub, { ttl: flags.ttl, reason: flags.reason, aepDir });
	} else {
		throw new Error("usage: aep-allow <grant|revoke|list|prune> [ToolName] [--ttl 15m] [--reason '...'] [--json]");
	}

	if (flags.json) {
		process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
	} else if (sub === "list") {
		if (!res.count) {
			process.stdout.write("no active temporary AEP grants\n");
		} else {
			for (const g of res.grants) {
				const rem = g.remainingMs == null ? "no-expiry" : `${Math.ceil(g.remainingMs / 1000)}s left`;
				process.stdout.write(`${g.tool} (${g.active ? rem : "expired"}) - ${g.reason}\n`);
			}
		}
	} else if (sub === "revoke") {
		process.stdout.write(`revoked ${res.tool} (removed=${res.removed})\n`);
	} else if (sub === "prune") {
		process.stdout.write(`pruned ${res.pruned} expired grant(s); ${res.remaining} active\n`);
	} else {
		const g = res.grant;
		process.stdout.write(`granted ${g.tool} for ${Math.round(g.ttlMs / 1000)}s (expires ${new Date(g.expiresAt).toISOString()})\n`);
	}
	return res;
}

module.exports = {
	DEFAULT_TTL_MS,
	MAX_TTL_MS,
	parseDurationMs,
	grantsFilePath,
	grantTool,
	revokeTool,
	listGrants,
	pruneGrants,
	main,
};

if (require.main === module) {
	try {
		main();
	} catch (err) {
		process.stderr.write(`aep-allow: ${err.message}\n`);
		process.exit(1);
	}
}
