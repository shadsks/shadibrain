#!/usr/bin/env node

// ShadiBrain Per-Project Cross-Session Task Ledger.
// Stores structured task status per project with atomic lockfiles, DLP redaction,
// and bounded SessionStart injection (<=1,500 chars by default) so context never explodes.
// Usage:
//   node ledger.js inject [cwd]
//   node ledger.js set <id> <status> <summary> [--cwd dir]
//   node ledger.js list [cwd]

const fs = require("fs");
const path = require("path");
const { loadConfig } = require("../core/config");
const {
	atomicWrite,
	dateOf,
	projectName,
	redact,
	withLock,
} = require("../core/lib");

function ledgerPath(cwd, cfg) {
	const resolved = cfg || loadConfig();
	const dir = resolved.memory.ledgerDir;
	return path.join(dir, `${projectName(cwd)}.md`);
}

function readLedger(cwd, cfg) {
	const file = ledgerPath(cwd, cfg);
	try {
		return fs.readFileSync(file, "utf8");
	} catch {
		return "";
	}
}

function upsertEntry(cwd, id, status, summary, cfg) {
	const file = ledgerPath(cwd, cfg);
	const safeId = String(id).replace(/[^A-Za-z0-9._-]/g, "");
	const safeStatus = String(status)
		.toLowerCase()
		.replace(/[^a-z-]/g, "");
	const safeSummary = redact(String(summary || ""))
		.replace(/\r?\n/g, " ")
		.trim();
	const row = `- [${safeStatus}] ${safeId}: ${safeSummary} (${dateOf()})`;

	withLock(file, () => {
		let lines = [];
		if (fs.existsSync(file)) {
			lines = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
		} else {
			lines = [`# ShadiBrain Task Ledger: ${projectName(cwd)}`];
		}
		const idx = lines.findIndex((l) => l.includes(` ${safeId}:`));
		if (idx >= 0) lines[idx] = row;
		else lines.push(row);
		atomicWrite(file, lines.join("\n") + "\n");
	});
	return { file, row };
}

function formatInject(cwd, cfg) {
	const resolved = cfg || loadConfig();
	const text = readLedger(cwd, resolved).trim();
	if (!text) return "";
	const cap = resolved.budgets.ledgerInjectCapChars || 1500;
	const bounded =
		text.length > cap
			? `${text.slice(0, cap - 24).trimEnd()}\n...(truncated to cap)`
			: text;
	return JSON.stringify({
		hookSpecificOutput: {
			hookEventName: "SessionStart",
			additionalContext: bounded,
		},
	});
}

module.exports = { ledgerPath, readLedger, upsertEntry, formatInject };

if (require.main === module) {
	const cmd = process.argv[2] || "list";
	const cfg = loadConfig();
	const cwd = process.cwd();
	if (cmd === "inject") {
		const out = formatInject(process.argv[3] || cwd, cfg);
		if (out) process.stdout.write(out);
	} else if (cmd === "set") {
		const [, , , id, status, ...rest] = process.argv;
		if (!id || !status || !rest.length) {
			console.error("Usage: ledger.js set <id> <status> <summary>");
			process.exit(1);
		}
		const res = upsertEntry(cwd, id, status, rest.join(" "), cfg);
		console.log(`Updated ${res.file}: ${res.row}`);
	} else {
		const text = readLedger(process.argv[3] || cwd, cfg);
		console.log(text || "(empty ledger)");
	}
}
