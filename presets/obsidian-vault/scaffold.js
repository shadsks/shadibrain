// ShadiBrain Obsidian Vault Folder Scaffold (zero hardcoded paths).
const fs = require("fs");
const path = require("path");

const DEFAULT_FOLDERS = [
	"Notes/ShadiBrain",
	"Notes/ShadiBrain/Inbox",
	"References/sessions",
	"docs/adr",
];

function scaffoldVault(vaultDir, opts = {}) {
	const root = path.resolve(vaultDir || process.env.SHADIBRAIN_VAULT || "");
	if (!vaultDir && !process.env.SHADIBRAIN_VAULT) {
		throw new Error("vaultDir or SHADIBRAIN_VAULT is required");
	}
	const created = [];
	for (const rel of DEFAULT_FOLDERS) {
		const full = path.join(root, rel);
		if (!opts.dryRun) fs.mkdirSync(full, { recursive: true });
		created.push(full);
	}
	return { ok: true, dryRun: Boolean(opts.dryRun), root, folders: created };
}

module.exports = { DEFAULT_FOLDERS, scaffoldVault };
