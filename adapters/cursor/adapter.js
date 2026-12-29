// ShadiBrain Native Cursor Adapter (.cursor/rules/shadibrain.mdc + .cursor/mcp.json).
const fs = require("fs");
const path = require("path");

function installCursor(projectDir, opts = {}) {
	const root = path.resolve(projectDir || process.cwd());
	const rulesFile = path.join(root, ".cursor", "rules", "shadibrain.mdc");
	const mcpFile = path.join(root, ".cursor", "mcp.json");
	const ruleContent = [
		"---",
		"description: ShadiBrain deterministic safety and zero-token booster discipline",
		"alwaysApply: true",
		"---",
		"# ShadiBrain for Cursor",
		"- Never write hardcoded secrets or run destructive shell commands.",
		"- Use the `shadibrain_run` MCP tool for zero-token symbol lookup and blast-radius checks.",
		"",
	].join("\n");

	if (!opts.dryRun) {
		fs.mkdirSync(path.dirname(rulesFile), { recursive: true });
		fs.writeFileSync(rulesFile, ruleContent, "utf8");
		const existing = fs.existsSync(mcpFile)
			? JSON.parse(fs.readFileSync(mcpFile, "utf8"))
			: {};
		existing.mcpServers = existing.mcpServers || {};
		existing.mcpServers["shadibrain-boosters"] = {
			command: "python",
			args: ["${SHADIBRAIN_ROOT}/boosters/sb_mcp_server.py"],
		};
		fs.writeFileSync(mcpFile, `${JSON.stringify(existing, null, 2)}\n`, "utf8");
	}
	return { host: "cursor", dryRun: Boolean(opts.dryRun), files: [rulesFile, mcpFile] };
}

module.exports = { installCursor };
