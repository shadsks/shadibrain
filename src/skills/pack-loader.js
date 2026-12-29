// ShadiBrain Modular Skill-Pack Registry & Progressive Index Builder (zero deps).
const fs = require("fs");
const path = require("path");

const REGISTRY_FILE = path.join(__dirname, "..", "..", "skills", "registry.json");
const MAX_ROUTER_CHARS = 9500;

function loadRegistry() {
	return JSON.parse(fs.readFileSync(REGISTRY_FILE, "utf8"));
}

function listPacks() {
	const reg = loadRegistry();
	return Object.entries(reg.packs).map(([id, meta]) => ({
		id,
		skillCount: meta.skills.length,
		...meta,
	}));
}

function buildRouterIndex(packIds, opts = {}) {
	const reg = loadRegistry();
	const cap = opts.maxChars || reg.maxRouterChars || MAX_ROUTER_CHARS;
	const chosen = packIds && packIds.length ? packIds : Object.keys(reg.packs);
	const lines = ["# ShadiBrain Skill Router Index", ""];
	let pruned = 0;

	for (const pid of chosen) {
		const pack = reg.packs[pid];
		if (!pack) throw new Error(`unknown skill pack: '${pid}'`);
		const row = `- **${pid}**: ${pack.skills.join(", ")} (${pack.description})`;
		const nextLen = lines.join("\n").length + row.length + 1;
		if (nextLen > cap) {
			pruned += 1;
			continue;
		}
		lines.push(row);
	}

	const text = `${lines.join("\n")}\n`;
	return {
		text,
		chars: text.length,
		withinCap: text.length <= cap,
		cap,
		prunedPacks: pruned,
	};
}

module.exports = { MAX_ROUTER_CHARS, loadRegistry, listPacks, buildRouterIndex };
