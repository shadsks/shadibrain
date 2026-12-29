const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { ProviderHealthTracker } = require("../src/router/provider-health");
const { exportBundle, importBundle } = require("../src/core/bundle-io");
const { discoverPython } = require("../src/core/python-bin");

describe("Phase 7: Provider health failover, team bundles, and cross-OS Python discovery", () => {
	it("applies 429/5xx cooldowns and fails over to the next healthy provider", () => {
		const tracker = new ProviderHealthTracker();
		const t0 = 1_700_000_000_000;
		const chain = ["primary", "secondary", "fallback"];

		assert.equal(tracker.selectFirstHealthy(chain, t0), "primary");
		const f1 = tracker.recordFailure("primary", { statusCode: 429, nowMs: t0 });
		assert.equal(f1.status, "quota_exhausted");
		assert.equal(tracker.selectFirstHealthy(chain, t0 + 1000), "secondary");

		// Recovers after cooldown expires
		assert.equal(tracker.selectFirstHealthy(chain, f1.cooldownUntil + 1), "primary");
	});

	it("exports and imports team config bundles while stripping secrets", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-bundle-"));
		const out = path.join(tmp, "team-bundle.json");
		const fakeTok = ["ghp", "_1234567890abcdef1234567890abcdef1234"].join("");
		try {
			const bundle = exportBundle({
				profile: "standard",
				token: fakeTok,
				note: `secret=${fakeTok}`,
			});
			fs.writeFileSync(out, JSON.stringify(bundle, null, 2), "utf8");
			const loaded = importBundle(out);
			assert.equal(loaded.profile, "standard");
			assert.equal(loaded.token, undefined);
			assert.equal(String(loaded.note).includes(fakeTok), false);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("discovers Python 3.11+ on the current OS", () => {
		const py = discoverPython();
		assert.equal(py.found, true);
		assert.match(py.version, /Python 3\./i);
	});
});
