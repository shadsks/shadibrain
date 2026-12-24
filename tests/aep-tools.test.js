const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
	parseDurationMs,
	grantTool,
	revokeTool,
	listGrants,
	pruneGrants,
} = require("../src/aep/aep-allow");
const { getMode, setMode } = require("../src/aep/aep-switch");
const { probeCall } = require("../src/aep/aep-probe");
const { readJournal } = require("../src/aep/aep-journal-tail");
const { admit, evaluateCall } = require("../src/aep/aep-admit");

const CLI_BIN = path.join(__dirname, "..", "bin", "shadibrain.js");

describe("aep-allow, aep-switch, aep-probe, aep-journal-tail, and CLI subcommands", () => {
	it("parses TTL durations and enforces allow-TTL expiration, revoke, and prune", () => {
		assert.equal(parseDurationMs("30s"), 30000);
		assert.equal(parseDurationMs("15m"), 900000);
		assert.equal(parseDurationMs("2h"), 7200000);
		assert.throws(() => parseDurationMs("bad"), /invalid TTL/);
		assert.throws(() => parseDurationMs("30d"), /out of bounds/);

		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-aep-allow-"));
		const t0 = 1_700_000_000_000;
		try {
			const g = grantTool("CustomTempTool", {
				aepDir: tmp,
				ttl: "10m",
				reason: "migration window",
				nowMs: t0,
			});
			assert.equal(g.ok, true);
			assert.equal(g.grant.expiresAt, t0 + 600000);

			// Active before expiration
			const activeVerdict = evaluateCall(
				{ tool_name: "CustomTempTool", tool_input: {} },
				{ aepDir: tmp, mode: "enforce", nowMs: t0 + 300000 },
			);
			assert.equal(activeVerdict.decision, "allow");
			assert.equal(activeVerdict.grantedByOverride, true);

			// Denied after TTL expires
			const expiredVerdict = evaluateCall(
				{ tool_name: "CustomTempTool", tool_input: {} },
				{ aepDir: tmp, mode: "enforce", nowMs: t0 + 700000 },
			);
			assert.equal(expiredVerdict.decision, "deny");

			// Prune removes expired grant
			const pruned = pruneGrants({ aepDir: tmp, nowMs: t0 + 700000 });
			assert.equal(pruned.pruned, 1);
			assert.equal(pruned.remaining, 0);

			// Re-grant and revoke explicitly
			grantTool("CustomTempTool", { aepDir: tmp, ttl: "5m", nowMs: t0 });
			assert.equal(listGrants({ aepDir: tmp, nowMs: t0 }).count, 1);
			const rev = revokeTool("CustomTempTool", { aepDir: tmp });
			assert.equal(rev.removed, 1);
			assert.equal(listGrants({ aepDir: tmp, nowMs: t0 }).count, 0);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("switches runtime mode (enforce, audit, off) and integrates with aep-admit", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-aep-switch-"));
		const prevEnv = process.env.SHADIBRAIN_AEP_MODE;
		delete process.env.SHADIBRAIN_AEP_MODE;
		try {
			assert.equal(getMode({ aepDir: tmp }).mode, "enforce");
			assert.throws(() => setMode("invalid", { aepDir: tmp }), /invalid AEP mode/);

			const s1 = setMode("audit", { aepDir: tmp, reason: "rollout check" });
			assert.equal(s1.mode, "audit");
			assert.equal(s1.previousMode, "enforce");
			assert.equal(getMode({ aepDir: tmp }).mode, "audit");
			assert.equal(getMode({ aepDir: tmp }).source, "file");

			// aep-admit honors persisted audit mode from mode.json
			const resAudit = evaluateCall(
				{ tool_name: "UnlistedTool", tool_input: {} },
				{ aepDir: tmp },
			);
			assert.equal(resAudit.mode, "audit");
			assert.equal(resAudit.decision, "deny");
			assert.equal(resAudit.enforcedDecision, "allow");

			// Switch to off -> bypasses evaluation
			setMode("off", { aepDir: tmp });
			const resOff = evaluateCall(
				{ tool_name: "UnlistedTool", tool_input: {} },
				{ aepDir: tmp },
			);
			assert.equal(resOff.mode, "off");
			assert.equal(resOff.decision, "allow");
		} finally {
			if (prevEnv !== undefined) process.env.SHADIBRAIN_AEP_MODE = prevEnv;
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("probes policy decisions without executing tools or writing to the journal", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-aep-probe-"));
		const journalPath = path.join(tmp, "aep-journal.jsonl");
		try {
			const denyProbe = probeCall({
				tool: "Bash",
				command: "rm -rf /",
				mode: "enforce",
				aepDir: tmp,
			});
			assert.equal(denyProbe.dryRun, true);
			assert.equal(denyProbe.decision, "deny");
			assert.ok(denyProbe.walls.some((w) => w.id === "DestructiveShell"));

			const allowProbe = probeCall({
				tool: "Read",
				filePath: "README.md",
				mode: "enforce",
				aepDir: tmp,
			});
			assert.equal(allowProbe.decision, "allow");

			// Probe never mutates the journal
			assert.equal(fs.existsSync(journalPath), false);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("filters aep-journal.jsonl by decision, tool, and family/wall id", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-aep-tail-"));
		const journalPath = path.join(tmp, "aep-journal.jsonl");
		try {
			admit(
				{ tool_name: "Read", tool_input: { file_path: "a.js" } },
				{ aepDir: tmp, journalPath, mode: "enforce" },
			);
			admit(
				{ tool_name: "Bash", tool_input: { command: "rm -rf /" } },
				{ aepDir: tmp, journalPath, mode: "enforce" },
			);
			admit(
				{ tool_name: "UnknownTool", tool_input: {} },
				{ aepDir: tmp, journalPath, mode: "enforce" },
			);

			const all = readJournal({ journalPath, limit: 10 });
			assert.equal(all.totalMatched, 3);

			const denies = readJournal({ journalPath, decision: "deny" });
			assert.equal(denies.totalMatched, 2);

			const shellOnly = readJournal({ journalPath, family: "DestructiveShell" });
			assert.equal(shellOnly.totalMatched, 1);
			assert.equal(shellOnly.entries[0].tool, "Bash");

			const toolOnly = readJournal({ journalPath, tool: "UnknownTool" });
			assert.equal(toolOnly.totalMatched, 1);
			assert.equal(toolOnly.entries[0].walls[0].id, "CapabilityLattice");
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("exposes shadibrain aep build|allow|switch|probe|tail subcommands over CLI", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-aep-cli-sub-"));
		const env = { ...process.env, SHADIBRAIN_AEP_DIR: tmp };
		delete env.SHADIBRAIN_AEP_MODE;
		try {
			const build = spawnSync(process.execPath, [CLI_BIN, "aep", "build", tmp], {
				env,
				encoding: "utf8",
			});
			assert.equal(build.status, 0, build.stderr);
			assert.ok(fs.existsSync(path.join(tmp, "policy.json")));

			const sw = spawnSync(process.execPath, [CLI_BIN, "aep", "switch", "audit", "--json"], {
				env,
				encoding: "utf8",
			});
			assert.equal(sw.status, 0, sw.stderr);
			assert.equal(JSON.parse(sw.stdout).mode, "audit");

			const allow = spawnSync(
				process.execPath,
				[CLI_BIN, "aep", "allow", "grant", "CliTempTool", "--ttl", "5m", "--json"],
				{ env, encoding: "utf8" },
			);
			assert.equal(allow.status, 0, allow.stderr);
			assert.equal(JSON.parse(allow.stdout).grant.tool, "CliTempTool");

			const probe = spawnSync(
				process.execPath,
				[CLI_BIN, "aep", "probe", "--tool", "Bash", "--command", "rm -rf /", "--mode", "enforce", "--json"],
				{ env, encoding: "utf8" },
			);
			assert.equal(probe.status, 2);
			assert.equal(JSON.parse(probe.stdout).decision, "deny");

			const tail = spawnSync(process.execPath, [CLI_BIN, "aep", "tail", "--json"], {
				env,
				encoding: "utf8",
			});
			assert.equal(tail.status, 0, tail.stderr);
			assert.equal(JSON.parse(tail.stdout).totalMatched, 0);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});
