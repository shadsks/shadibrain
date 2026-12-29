const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { loadRouting, getBundle, auditMcpConfig } = require("../src/mcp/mcp-router");

describe("Phase 5: MCP one-owner router and conflict detection", () => {
	it("loads Superbrain v3.5 one-owner routing table and preset bundles", () => {
		const routing = loadRouting();
		assert.equal(routing.owners.browser, "blood-browser");
		assert.equal(routing.owners.zero_token_boosters, "shadibrain-boosters");
		assert.ok(getBundle("core-minimal").servers.includes("shadibrain-boosters"));
		assert.ok(getBundle("blood-browser").servers.includes("blood-browser"));
		assert.throws(() => getBundle("nonexistent"), /unknown MCP bundle/);
	});

	it("detects duplicate browser MCP server bloat", () => {
		const clean = auditMcpConfig({ "shadibrain-boosters": {}, "blood-browser": {} });
		assert.equal(clean.ok, true);

		const bloated = auditMcpConfig({
			"blood-browser": {},
			playwright: {},
			"chrome-devtools": {},
		});
		assert.equal(bloated.ok, false);
		assert.equal(bloated.conflicts[0].capability, "browser");
	});
});
