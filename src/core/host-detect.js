// ShadiBrain Multi-Host Auto-Detector (detects installed coding agent hosts).
const fs = require("fs");
const os = require("os");
const path = require("path");

const SUPPORTED_HOSTS = [
	"claude",
	"antigravity",
	"cursor",
	"opencode",
	"hermes",
	"qoder",
	"generic",
];

function detectHosts(homeDir = os.homedir()) {
	const checks = [
		{ host: "claude", dir: path.join(homeDir, ".claude") },
		{ host: "antigravity", dir: path.join(homeDir, ".gemini", "antigravity") },
		{ host: "cursor", dir: path.join(homeDir, ".cursor") },
		{ host: "opencode", dir: path.join(homeDir, ".config", "opencode") },
		{ host: "hermes", dir: path.join(homeDir, ".hermes") },
		{ host: "qoder", dir: path.join(homeDir, ".qoder") },
	];
	return checks.map((c) => ({
		host: c.host,
		installed: fs.existsSync(c.dir),
		configDir: c.dir,
	}));
}

module.exports = { SUPPORTED_HOSTS, detectHosts };
