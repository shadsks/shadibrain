const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { normalizeHost, normalizeEvent } = require("../adapters/shared/normalize-event");
const { installCursor } = require("../adapters/cursor/adapter");
const { createOpenCodePlugin } = require("../adapters/opencode/adapter");
const { createHermesPlugin } = require("../adapters/hermes/plugin");
const { createQoderPlugin } = require("../adapters/qoder/plugin");
const { installGeneric } = require("../adapters/generic/adapter");
const { detectHosts, SUPPORTED_HOSTS } = require("../src/core/host-detect");
const { activate, readState, reset } = require("../src/coordinator/coord-state");
const { checkCoordinatorEdit } = require("../src/coordinator/coordinator-guard");
const { validateHandoff } = require("../src/coordinator/handoff-validator");
const { recordHandoff } = require("../src/coordinator/relay");

describe("Phase 4: 7-host adapters, event normalizer, and coordinator runtime", () => {
	it("normalizes hook events across all 7 supported hosts", () => {
		assert.equal(SUPPORTED_HOSTS.length, 7);
		assert.equal(normalizeHost("agy"), "antigravity");
		assert.equal(normalizeHost("claude-code"), "claude");

		const agy = normalizeEvent("antigravity", "pre-tool", {
			toolCall: { name: "run_command", args: { CommandLine: "rm -rf /" } },
		});
		assert.equal(agy.host, "antigravity");
		assert.equal(agy.command, "rm -rf /");

		const cur = normalizeEvent("cursor", "before-shell", { command: "git push -f" });
		assert.equal(cur.toolName, "Bash");
		assert.equal(cur.command, "git push -f");
	});

	it("runs Cursor, OpenCode, Hermes, Qoder, and Generic adapters cleanly", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-adapters-"));
		try {
			const cRes = installCursor(tmp);
			assert.ok(fs.existsSync(cRes.files[0]));
			assert.ok(fs.existsSync(cRes.files[1]));

			const gRes = installGeneric(tmp);
			assert.ok(fs.readFileSync(gRes.files[0], "utf8").includes("shadibrain:start"));

			const oc = createOpenCodePlugin();
			assert.equal(oc.onToolCall({ tool_name: "Bash", tool_input: { command: "rm -rf /" } }).decision, "deny");
			assert.equal(oc.onToolCall({ tool_name: "Bash", tool_input: { command: "npm test" } }).decision, "allow");

			const hm = createHermesPlugin();
			assert.equal(hm.evaluate({ tool_name: "Bash", tool_input: { command: "git push -f" } }).decision, "deny");

			const qd = createQoderPlugin();
			assert.equal(qd.evaluate({ tool_name: "Read", tool_input: { file_path: "a.js" } }).decision, "allow");

			const hosts = detectHosts(tmp);
			assert.equal(hosts.length, 6);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("enforces coordinator-guard, handoff validation, and DLP-redacted relay journal", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-coord-"));
		const jPath = path.join(tmp, "relay.jsonl");
		try {
			activate({ dir: tmp });
			assert.equal(readState({ dir: tmp }).active, true);

			const blocked = checkCoordinatorEdit(
				{ tool_name: "Edit", tool_input: { file_path: "src/app.js" } },
				{ dir: tmp },
			);
			assert.equal(blocked.decision, "deny");

			const docOk = checkCoordinatorEdit(
				{ tool_name: "Edit", tool_input: { file_path: "docs/plan.md" } },
				{ dir: tmp },
			);
			assert.equal(docOk.decision, "allow");

			reset({ dir: tmp });
			assert.equal(readState({ dir: tmp }).active, false);

			assert.equal(validateHandoff("Outcome: done\nVerified: npm test\nNext: push").valid, true);
			assert.equal(validateHandoff("no sections").valid, false);

			const fakeTok = ["ghp", "_1234567890abcdef1234567890abcdef1234"].join("");
			const rec = recordHandoff(jPath, {
				taskId: "T1",
				outcome: "done",
				report: `Verified: ok ${fakeTok}\nNext: done`,
			});
			assert.equal(rec.valid, true);
			assert.equal(fs.readFileSync(jPath, "utf8").includes(fakeTok), false);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});
