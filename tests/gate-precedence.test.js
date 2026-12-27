const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { classify: classifyBash, formatHookDecision } = require("../src/guards/bash-guard");
const { evaluateCall, toHookDecision, resolveGatePrecedence } = require("../src/aep/aep-admit");

describe("cross-gate precedence (hard-deny > AEP > ask > allow) and unified hook schema", () => {
	it("produces identical hookSpecificOutput schema from bash-guard and aep-admit", () => {
		const b = formatHookDecision("deny", "recursive root delete", "bash-guard");
		const a = toHookDecision(
			evaluateCall(
				{ tool_name: "UnknownEvilTool", tool_input: {} },
				{ mode: "enforce" },
			),
		);

		assert.equal(b.decision, "deny");
		assert.equal(a.decision, "deny");
		assert.equal(b.hookSpecificOutput.hookEventName, "PreToolUse");
		assert.equal(a.hookSpecificOutput.hookEventName, "PreToolUse");
		assert.equal(b.hookSpecificOutput.permissionDecision, "deny");
		assert.equal(a.hookSpecificOutput.permissionDecision, "deny");
		assert.match(b.hookSpecificOutput.permissionDecisionReason, /shadibrain bash-guard:/);
		assert.match(a.hookSpecificOutput.permissionDecisionReason, /shadibrain aep-admit:/);
	});

	it("prioritizes hard-deny (bash-guard) over AEP deny, ask, and allow", () => {
		const bashDeny = classifyBash("rm -rf /", { home: "/home/dev" });
		const aepAllow = evaluateCall(
			{ tool_name: "Read", tool_input: { file_path: "a.js" } },
			{ mode: "enforce" },
		);
		const aepDeny = evaluateCall(
			{ tool_name: "UnknownTool", tool_input: {} },
			{ mode: "enforce" },
		);

		const r1 = resolveGatePrecedence(bashDeny, aepAllow);
		assert.equal(r1.decision, "deny");
		assert.equal(r1.winner, "bash-guard");

		const r2 = resolveGatePrecedence(bashDeny, aepDeny);
		assert.equal(r2.decision, "deny");
		assert.equal(r2.winner, "bash-guard");
	});

	it("prioritizes AEP deny over bash-guard ask and allow", () => {
		const bashAsk = classifyBash("git reset --hard HEAD~1", { home: "/home/dev" });
		const aepDeny = evaluateCall(
			{ tool_name: "UnknownTool", tool_input: {} },
			{ mode: "enforce" },
		);

		const res = resolveGatePrecedence(bashAsk, aepDeny);
		assert.equal(res.decision, "deny");
		assert.equal(res.winner, "aep-admit");
		assert.equal(res.hookSpecificOutput.permissionDecision, "deny");
	});

	it("prioritizes ask over allow, and returns allow only when every gate allows", () => {
		const bashAsk = classifyBash("git reset --hard HEAD~1", { home: "/home/dev" });
		const aepAllow = evaluateCall(
			{ tool_name: "Read", tool_input: { file_path: "README.md" } },
			{ mode: "enforce" },
		);

		const askRes = resolveGatePrecedence(bashAsk, aepAllow);
		assert.equal(askRes.decision, "ask");
		assert.equal(askRes.winner, "bash-guard");
		assert.equal(askRes.hookSpecificOutput.permissionDecision, "ask");

		const bashAllow = classifyBash("npm test", { home: "/home/dev" });
		const allowRes = resolveGatePrecedence(bashAllow, aepAllow);
		assert.equal(allowRes.decision, "allow");
		assert.equal(allowRes.winner, "allow");
		assert.equal(allowRes.hookSpecificOutput, null);
	});
});
