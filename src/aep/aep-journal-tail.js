#!/usr/bin/env node

// ShadiBrain AEP Audit Journal Viewer (zero runtime dependencies).
// Reads `<aepDir>/aep-journal.jsonl` and filters entries by decision, tool,
// or wall/family id with bounded tail output.
//
// Usage:
//   node src/aep/aep-journal-tail.js [--limit 20] [--decision deny|ask|allow] [--tool Bash] [--family DestructiveShell] [--aep-dir DIR] [--json]

const fs = require("fs");
const path = require("path");

const { resolveAepDir } = require("./aep-admit");

function journalFilePath(aepDir) {
	return path.join(resolveAepDir(aepDir), "aep-journal.jsonl");
}

function readJournal(opts = {}) {
	const filePath = opts.journalPath || journalFilePath(opts.aepDir);
	const limit = Math.max(1, Math.min(500, Number.parseInt(String(opts.limit ?? 20), 10) || 20));
	const decisionFilter = opts.decision ? String(opts.decision).trim().toLowerCase() : null;
	const toolFilter = opts.tool ? String(opts.tool).trim().toLowerCase() : null;
	const familyFilter = opts.family ? String(opts.family).trim().toLowerCase() : null;

	if (!fs.existsSync(filePath)) {
		return { journalPath: filePath, totalMatched: 0, entries: [] };
	}

	const matched = [];
	const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
	for (const raw of lines) {
		const line = raw.trim();
		if (!line) continue;
		let entry;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (decisionFilter && String(entry.decision || "").toLowerCase() !== decisionFilter) {
			continue;
		}
		if (toolFilter && String(entry.tool || "").toLowerCase() !== toolFilter) {
			continue;
		}
		if (familyFilter) {
			const walls = Array.isArray(entry.walls) ? entry.walls : [];
			const hitWall = walls.some(
				(w) =>
					String(w.id || "").toLowerCase().includes(familyFilter) ||
					String(w.reason || "").toLowerCase().includes(familyFilter),
			);
			const hitReason = String(entry.reason || "").toLowerCase().includes(familyFilter);
			if (!hitWall && !hitReason) continue;
		}
		matched.push(entry);
	}

	const tail = matched.slice(-limit);
	return {
		journalPath: filePath,
		totalMatched: matched.length,
		entries: tail,
	};
}

function formatEntry(e) {
	const walls = (e.walls || []).map((w) => w.id).join(",");
	const wallTag = walls ? ` [${walls}]` : "";
	return `${e.ts || "-"} | ${String(e.decision || "?").toUpperCase()} (${e.mode || "?"}) | ${e.tool || "?"}${wallTag} | ${e.reason || ""}`;
}

function main(argv = process.argv.slice(2)) {
	const flags = {};
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === "--json") {
			flags.json = true;
		} else if (a.startsWith("--") && argv[i + 1] !== undefined) {
			flags[a.slice(2)] = argv[++i];
		}
	}

	const res = readJournal({
		aepDir: flags["aep-dir"],
		journalPath: flags.journal,
		limit: flags.limit,
		decision: flags.decision,
		tool: flags.tool,
		family: flags.family || flags.wall,
	});

	if (flags.json) {
		process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
	} else if (!res.entries.length) {
		process.stdout.write(`no matching AEP journal entries (${res.journalPath})\n`);
	} else {
		for (const e of res.entries) {
			process.stdout.write(`${formatEntry(e)}\n`);
		}
	}
	return res;
}

module.exports = {
	journalFilePath,
	readJournal,
	formatEntry,
	main,
};

if (require.main === module) {
	try {
		main();
	} catch (err) {
		process.stderr.write(`aep-journal-tail: ${err.message}\n`);
		process.exit(1);
	}
}
