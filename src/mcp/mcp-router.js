// ShadiBrain MCP One-Owner Router & Conflict Detector (zero runtime dependencies).
const fs = require("fs");
const path = require("path");

const ROUTING_FILE = path.join(__dirname, "mcp-routing.json");

function loadRouting() {
	return JSON.parse(fs.readFileSync(ROUTING_FILE, "utf8"));
}

function getBundle(name) {
	const routing = loadRouting();
	const servers = routing.bundles[name];
	if (!servers) {
		throw new Error(`unknown MCP bundle '${name}' (valid: ${Object.keys(routing.bundles).join(", ")})`);
	}
	return { bundle: name, servers };
}

function auditMcpConfig(mcpServers = {}) {
	const names = Object.keys(mcpServers || {});
	const conflicts = [];
	const browserServers = names.filter((n) =>
		/(playwright|puppeteer|chrome-devtools|agent-browser|blood-browser)/i.test(n),
	);
	if (browserServers.length > 1) {
		conflicts.push({
			capability: "browser",
			servers: browserServers,
			recommendation: "Keep only 'blood-browser' as single browser owner to prevent schema bloat.",
		});
	}
	const symbolServers = names.filter((n) => /(jcodemunch|ctags|code-index)/i.test(n));
	if (symbolServers.length > 1) {
		conflicts.push({
			capability: "outline_symbols",
			servers: symbolServers,
			recommendation: "Keep only one symbol/outline MCP server.",
		});
	}
	return {
		ok: conflicts.length === 0,
		serverCount: names.length,
		conflicts,
	};
}

module.exports = { loadRouting, getBundle, auditMcpConfig };
