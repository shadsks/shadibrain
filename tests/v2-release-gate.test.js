const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "..");

describe("Phase 8: ShadiBrain v2.0.0 GA release gate", () => {
	it("aligns package.json and .claude-plugin/plugin.json at v2.0.0", () => {
		const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
		const plugin = JSON.parse(
			fs.readFileSync(path.join(REPO_ROOT, ".claude-plugin", "plugin.json"), "utf8"),
		);
		assert.equal(pkg.version, "2.0.0");
		assert.equal(plugin.version, "2.0.0");
	});

	it("ships all 8 v2.0 architectural layers with zero broken README guide links", () => {
		const requiredPaths = [
			"src/guards/bash-guard.js",
			"src/guards/scan.js",
			"src/guards/sarif-reporter.js",
			"src/aep/aep-build-policy.js",
			"src/aep/aep-admit.js",
			"rules/astgrep/sgconfig.yml",
			"rules/semgrep/shadibrain-security.yml",
			"adapters/antigravity/plugin.json",
			"src/coordinator/coord-state.js",
			"compress/core.py",
			"src/mcp/mcp-router.js",
			"skills/registry.json",
			"src/router/provider-health.js",
			"boosters/sb_mcp_server.py",
		];
		for (const rel of requiredPaths) {
			assert.ok(fs.existsSync(path.join(REPO_ROOT, rel)), `missing required v2.0 file: ${rel}`);
		}

		const readme = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
		const links = [...readme.matchAll(/\]\((docs\/[^)#\s]+)\)/g)].map((m) => m[1]);
		assert.ok(links.length >= 8);
		for (const rel of links) {
			assert.ok(fs.existsSync(path.join(REPO_ROOT, rel)), `broken README link: ${rel}`);
		}
	});
});
