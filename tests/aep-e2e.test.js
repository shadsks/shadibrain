const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { buildPolicy } = require("../src/aep/aep-build-policy");
const { admit } = require("../src/aep/aep-admit");
const { grantTool, revokeTool } = require("../src/aep/aep-allow");
const { setMode, getMode } = require("../src/aep/aep-switch");
const { readJournal } = require("../src/aep/aep-journal-tail");
const { PROFILES } = require("../src/core/config");
const { buildHooksForProfile } = require("../src/core/init");

const REPO_ROOT = path.resolve(__dirname, "..");

describe("AEP end-to-end policy compile -> admit -> journal -> allow workflow", () => {
	it("runs full compile -> enforce deny -> temporary allow -> admit -> revoke -> audit journal flow", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-aep-e2e-"));
		const journalPath = path.join(tmp, "aep-journal.jsonl");
		const prevEnv = process.env.SHADIBRAIN_AEP_MODE;
		delete process.env.SHADIBRAIN_AEP_MODE;
		try {
			// 1. Compile policy lattice into temp AEP dir
			const built = buildPolicy({ outDir: tmp });
			assert.ok(fs.existsSync(built.policyJsonPath));
			assert.ok(fs.existsSync(built.latticeOutPath));
			assert.ok(fs.existsSync(built.gapOutPath));

			// 2. Enforce mode denies unlisted custom tool
			setMode("enforce", { aepDir: tmp, reason: "e2e" });
			assert.equal(getMode({ aepDir: tmp }).mode, "enforce");
			const blocked = admit(
				{ tool_name: "DeployClusterTool", tool_input: { target: "staging" }, session_id: "e2e-1" },
				{ aepDir: tmp, policyPath: built.policyJsonPath, journalPath },
			);
			assert.equal(blocked.decision, "deny");
			assert.equal(blocked.enforcedDecision, "deny");

			// 3. Operator issues temporary TTL grant -> same tool is now admitted
			grantTool("DeployClusterTool", { aepDir: tmp, ttl: "10m", reason: "approved release" });
			const allowed = admit(
				{ tool_name: "DeployClusterTool", tool_input: { target: "staging" }, session_id: "e2e-1" },
				{ aepDir: tmp, policyPath: built.policyJsonPath, journalPath },
			);
			assert.equal(allowed.decision, "allow");
			assert.equal(allowed.grantedByOverride, true);

			// 4. Revoke grant -> denied again
			revokeTool("DeployClusterTool", { aepDir: tmp });
			const deniedAgain = admit(
				{ tool_name: "DeployClusterTool", tool_input: { target: "staging" }, session_id: "e2e-1" },
				{ aepDir: tmp, policyPath: built.policyJsonPath, journalPath },
			);
			assert.equal(deniedAgain.decision, "deny");

			// 5. Switch to audit mode -> logs deny verdict without blocking
			setMode("audit", { aepDir: tmp, reason: "post-release observation" });
			const audited = admit(
				{ tool_name: "DeployClusterTool", tool_input: { target: "staging" }, session_id: "e2e-1" },
				{ aepDir: tmp, policyPath: built.policyJsonPath, journalPath },
			);
			assert.equal(audited.mode, "audit");
			assert.equal(audited.decision, "deny");
			assert.equal(audited.enforcedDecision, "allow");

			// 6. Verify all 4 events captured in audit journal
			const all = readJournal({ journalPath, limit: 20 });
			assert.equal(all.totalMatched, 4);
			assert.equal(readJournal({ journalPath, decision: "deny" }).totalMatched, 3);
			assert.equal(readJournal({ journalPath, decision: "allow" }).totalMatched, 1);
		} finally {
			if (prevEnv !== undefined) process.env.SHADIBRAIN_AEP_MODE = prevEnv;
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("wires aep-admit.js into full profile hooks while keeping minimal and standard opt-in", () => {
		const minimalHooks = JSON.stringify(buildHooksForProfile(PROFILES.minimal, REPO_ROOT));
		const standardHooks = JSON.stringify(buildHooksForProfile(PROFILES.standard, REPO_ROOT));
		const fullHooks = JSON.stringify(buildHooksForProfile(PROFILES.full, REPO_ROOT));

		assert.equal(minimalHooks.includes("aep-admit.js"), false);
		assert.equal(standardHooks.includes("aep-admit.js"), false);
		assert.equal(fullHooks.includes("aep-admit.js"), true);
	});

	it("executes cross-platform aep-apply-policy script for the current OS", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-aep-apply-"));
		try {
			const res =
				process.platform === "win32"
					? spawnSync(
							"powershell",
							[
								"-NoProfile",
								"-ExecutionPolicy",
								"Bypass",
								"-File",
								path.join(REPO_ROOT, "src", "aep", "aep-apply-policy.ps1"),
								"-OutDir",
								tmp,
								"-Mode",
								"audit",
							],
							{ encoding: "utf8" },
						)
					: spawnSync(
							"sh",
							[path.join(REPO_ROOT, "src", "aep", "aep-apply-policy.sh"), tmp],
							{ encoding: "utf8", env: { ...process.env, SHADIBRAIN_AEP_MODE: "audit" } },
						);

			assert.equal(res.status, 0, res.stderr || res.stdout);
			assert.ok(fs.existsSync(path.join(tmp, "policy.json")));
			assert.ok(fs.existsSync(path.join(tmp, "mode.json")));
			const modeData = JSON.parse(fs.readFileSync(path.join(tmp, "mode.json"), "utf8"));
			assert.equal(modeData.mode, "audit");
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});
