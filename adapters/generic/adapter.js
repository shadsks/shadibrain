// ShadiBrain Generic AGENTS.md + MCP Fallback Adapter (for any coding agent host).
const fs = require("fs");
const path = require("path");

function installGeneric(projectDir, opts = {}) {
	const root = path.resolve(projectDir || process.cwd());
	const agentsFile = path.join(root, "AGENTS.md");
	const block = [
		"<!-- shadibrain:start -->",
		"# ShadiBrain Guardrails",
		"- Run `shadibrain check-bash` / `shadibrain scan` before destructive ops or commits.",
		"- Use `shadibrain mcp` for zero-token symbol lookup, blast radius, and hybrid memory.",
		"<!-- shadibrain:end -->",
		"",
	].join("\n");

	if (!opts.dryRun) {
		const existing = fs.existsSync(agentsFile)
			? fs.readFileSync(agentsFile, "utf8")
			: "";
		if (!existing.includes("<!-- shadibrain:start -->")) {
			fs.writeFileSync(agentsFile, existing ? `${existing.trimEnd()}\n\n${block}` : block, "utf8");
		}
	}
	return { host: "generic", dryRun: Boolean(opts.dryRun), files: [agentsFile] };
}

module.exports = { installGeneric };
