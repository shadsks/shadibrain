const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { listPacks, buildRouterIndex, MAX_ROUTER_CHARS } = require("../src/skills/pack-loader");
const { scaffoldVault } = require("../presets/obsidian-vault/scaffold");

describe("Phase 6: Modular skill packs, Blood Toolchain metadata, and Obsidian scaffold", () => {
	it("lists all 10 Superbrain v3.5 skill packs including blood-browser and bloodbag", () => {
		const packs = listPacks();
		const ids = packs.map((p) => p.id);
		assert.equal(packs.length, 10);
		assert.ok(ids.includes("engineering"));
		assert.ok(ids.includes("blood-browser"));
		assert.ok(ids.includes("bloodbag"));
		assert.ok(ids.includes("orchestration"));
		assert.equal(ids.includes("design-unslop"), false);
	});

	it("enforces hard 9,500-char combined skill-router ceiling even with all packs installed", () => {
		const full = buildRouterIndex();
		assert.equal(full.withinCap, true);
		assert.ok(full.chars <= MAX_ROUTER_CHARS);

		const tight = buildRouterIndex(null, { maxChars: 220 });
		assert.equal(tight.withinCap, true);
		assert.ok(tight.prunedPacks > 0);
	});

	it("scaffolds Obsidian vault directories in dry-run and real mode", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-vault-"));
		try {
			const dry = scaffoldVault(tmp, { dryRun: true });
			assert.equal(dry.ok, true);
			assert.equal(fs.existsSync(path.join(tmp, "Notes", "ShadiBrain")), false);

			const real = scaffoldVault(tmp, { dryRun: false });
			assert.equal(real.ok, true);
			assert.equal(fs.existsSync(path.join(tmp, "Notes", "ShadiBrain", "Inbox")), true);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});
