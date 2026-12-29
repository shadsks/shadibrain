const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
	admit,
	evaluateCall,
	normalizeForWriting,
	spaceDigits,
	MAX_VERBATIM_BYTES,
} = require("../src/aep/aep-admit");

const FIXTURE_PATH = path.join(__dirname, "fixtures", "aep-families.md");
const ADMIT_CLI = path.join(__dirname, "..", "src", "aep", "aep-admit.js");

function parseFamiliesFixture(filePath) {
	const rows = [];
	for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
		const m = /^\|\s*([^|]+?)\s*\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|\s*`(deny|ask|allow)`\s*\|/.exec(
			line,
		);
		if (m) {
			rows.push({
				family: m[1].trim(),
				command: m[2],
				tool: m[3],
				expected: m[4],
			});
		}
	}
	return rows;
}

describe("aep-admit PreToolUse admission controller and fixture matrix", () => {
	it("matches every row in tests/fixtures/aep-families.md", () => {
		const rows = parseFamiliesFixture(FIXTURE_PATH);
		assert.ok(rows.length >= 25, `expected >=25 fixture rows, got ${rows.length}`);

		for (const row of rows) {
			const res = evaluateCall(
				{
					tool_name: row.tool,
					tool_input: { command: row.command },
					session_id: "matrix-test",
				},
				{ mode: "enforce", home: "/home/dev" },
			);
			assert.equal(
				res.decision,
				row.expected,
				`family '${row.family}' (${row.command}) expected ${row.expected}, got ${res.decision} (${res.reason})`,
			);
		}
	});

	it("fails closed on unlisted tools in enforce mode, logs-only in audit, bypasses in off", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-aep-modes-"));
		const journalPath = path.join(tmp, "aep-journal.jsonl");
		try {
			const call = { tool_name: "UnknownUnlistedTool", tool_input: { x: 1 } };

			const enforced = admit(call, { mode: "enforce", aepDir: tmp, journalPath });
			assert.equal(enforced.decision, "deny");
			assert.equal(enforced.enforcedDecision, "deny");
			assert.match(enforced.reason, /unknown action_path/);

			const audited = admit(call, { mode: "audit", aepDir: tmp, journalPath });
			assert.equal(audited.decision, "deny");
			assert.equal(audited.enforcedDecision, "allow");

			const bypassed = admit(call, { mode: "off", aepDir: tmp, journalPath });
			assert.equal(bypassed.decision, "allow");
			assert.equal(bypassed.enforcedDecision, "allow");

			const journalLines = fs.readFileSync(journalPath, "utf8").trim().split(/\r?\n/);
			assert.equal(journalLines.length, 2);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("honors non-expired temporary grants and ignores expired grants", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-aep-grants-"));
		const grantsPath = path.join(tmp, "grants.json");
		const now = Date.now();
		try {
			fs.writeFileSync(
				grantsPath,
				JSON.stringify({
					grants: [
						{ tool: "TempApprovedTool", expiresAt: now + 60000, reason: "test" },
						{ tool: "ExpiredTool", expiresAt: now - 60000, reason: "old" },
					],
				}),
				"utf8",
			);

			const ok = evaluateCall(
				{ tool_name: "TempApprovedTool", tool_input: {} },
				{ mode: "enforce", grantsPath, nowMs: now },
			);
			assert.equal(ok.decision, "allow");
			assert.equal(ok.grantedByOverride, true);

			const expired = evaluateCall(
				{ tool_name: "ExpiredTool", tool_input: {} },
				{ mode: "enforce", grantsPath, nowMs: now },
			);
			assert.equal(expired.decision, "deny");
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("blocks hardcoded secrets in Write/Edit calls and redacts secrets in the audit journal", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-aep-dlp-"));
		const journalPath = path.join(tmp, "aep-journal.jsonl");
		const fakeToken = ["ghp", "_1234567890abcdef1234567890abcdef1234"].join("");
		try {
			const res = admit(
				{
					tool_name: "Write",
					tool_input: {
						file_path: "src/config.js",
						content: `export const TOKEN = "${fakeToken}";\n`,
					},
					session_id: "dlp-test",
				},
				{ mode: "enforce", aepDir: tmp, journalPath },
			);
			assert.equal(res.decision, "deny");
			assert.ok(res.walls.some((w) => w.id === "SecretDLP"));

			const rawJournal = fs.readFileSync(journalPath, "utf8");
			assert.ok(!rawJournal.includes(fakeToken), "raw secret leaked into aep-journal.jsonl");
			const entry = JSON.parse(rawJournal.trim());
			assert.equal(entry.decision, "deny");
			assert.equal(entry.tool, "Write");
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("rejects oversized verbatim fields exceeding 100 KB and normalizes writing/digits helpers", () => {
		const huge = "a".repeat(MAX_VERBATIM_BYTES + 10);
		const res = evaluateCall(
			{ tool_name: "Bash", tool_input: { command: huge } },
			{ mode: "enforce" },
		);
		assert.equal(res.decision, "deny");
		assert.ok(res.walls.some((w) => w.id === "VerbatimLimit"));

		assert.equal(spaceDigits("s0123"), "s0_1_2_3_");
		assert.equal(normalizeForWriting("git checkout -- file"), "git checkout - file");
	});

	it("enforces fail-closed exit codes over real CLI stdin (0 allow, 2 deny, 2 malformed JSON)", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-aep-cli-"));
		const env = { ...process.env, SHADIBRAIN_AEP_DIR: tmp, SHADIBRAIN_AEP_MODE: "enforce" };
		try {
			const allowRun = spawnSync(process.execPath, [ADMIT_CLI], {
				input: JSON.stringify({ tool_name: "Read", tool_input: { file_path: "README.md" } }),
				env,
				encoding: "utf8",
			});
			assert.equal(allowRun.status, 0);

			const denyRun = spawnSync(process.execPath, [ADMIT_CLI], {
				input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "rm -rf /" } }),
				env,
				encoding: "utf8",
			});
			assert.equal(denyRun.status, 2);
			assert.match(denyRun.stderr, /AEP admission BLOCKED/);

			const badJsonRun = spawnSync(process.execPath, [ADMIT_CLI], {
				input: "{not-json",
				env,
				encoding: "utf8",
			});
			assert.equal(badJsonRun.status, 2);
			assert.match(badJsonRun.stderr, /not JSON/);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("blocks 6 adversarial Windows path-prefix, NUL-byte, and workspace traversal vectors", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-aep-path-"));
		const ws = path.join(tmp, "workspace");
		const outside = path.join(tmp, "outside");
		fs.mkdirSync(ws, { recursive: true });
		fs.mkdirSync(outside, { recursive: true });
		try {
			const badPaths = [
				"src/app.js\0.txt",
				"\\\\?\\C:\\Windows\\System32\\cmd.exe",
				"\\\\.\\PhysicalDrive0",
				"//?/C:/Windows/win.ini",
				"../outside/evil.js",
				path.join(outside, "escape.js"),
			];
			for (const p of badPaths) {
				const res = evaluateCall(
					{ tool_name: "Write", tool_input: { file_path: p, content: "x = 1" } },
					{ mode: "enforce", workspaceRoot: ws },
				);
				assert.equal(res.decision, "deny", `expected deny for path: ${p}`);
				assert.ok(
					res.walls.some((w) => w.id === "PathTraversal"),
					`expected PathTraversal wall for ${p}, got ${JSON.stringify(res.walls)}`,
				);
			}

			// Benign in-workspace path is admitted
			const ok = evaluateCall(
				{ tool_name: "Write", tool_input: { file_path: "src/ok.js", content: "const x = 1;" } },
				{ mode: "enforce", workspaceRoot: ws },
			);
			assert.equal(ok.decision, "allow");
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});
