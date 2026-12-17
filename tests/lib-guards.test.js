const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
	atomicWrite,
	withLock,
	redact,
	detectSecrets,
	cleanName,
} = require("../src/core/lib");
const { PROFILES, deepMerge } = require("../src/core/config");
const {
	hasGoWord,
	isGoPrompt,
	evaluateWrite,
	evaluatePrompt,
	evaluateSpawn,
	evaluateStop,
} = require("../src/guards/lifecycle-guards");

const j = (...parts) => parts.join("");

test("atomicWrite and withLock persist data cleanly", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shadibrain-lib-"));
	try {
		const target = path.join(tmp, "nested", "state.json");
		withLock(target, () => atomicWrite(target, '{"ok":true}'));
		assert.strictEqual(fs.readFileSync(target, "utf8"), '{"ok":true}');
		assert.strictEqual(fs.existsSync(`${target}.lock`), false);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("cleanName sanitizes Windows-illegal characters and dot traversal", () => {
	assert.strictEqual(cleanName("my:proj*name"), "my_proj_name");
	assert.strictEqual(cleanName(".."), "root");
});

test("DLP detects and redacts synthetic secret families with zero false positives", () => {
	const samples = [
		j("ghp", "_1234567890abcdef1234567890abcdef1234"),
		j("AKIA", "IOSFODNN7EXAMPLE"),
		j("sk-", "test-1234567890abcdefghijklmnop"),
		j("AIza", "SyD-ExampleKey1234567890abcdefghijk"),
		j("postgres://user:", "synthpass123", "@host:5432/db"),
		j("API_", 'KEY="synthetic_secret_value_1234"'),
	];
	for (const s of samples) {
		assert.ok(detectSecrets(s).length > 0, `expected detection for sample`);
		assert.ok(redact(s).includes("[REDACTED]"));
	}
	assert.strictEqual(
		detectSecrets("const key = process.env.API_KEY;").length,
		0,
	);
	assert.strictEqual(redact("Email ops@example.com"), "Email ops@example.com");
	assert.strictEqual(redact("Email alice@private-corp.io"), "Email [REDACTED]");
});

test("Go-Gate parses explicit go-words and rejects negations and questions", () => {
	assert.strictEqual(isGoPrompt("Looks great, go ahead and build it."), true);
	assert.strictEqual(isGoPrompt("Do not start yet."), false);
	assert.strictEqual(isGoPrompt("Should we go back over the plan?"), false);
	assert.strictEqual(hasGoWord("continue discussing options"), false);
});

test("PreToolUse write-guard blocks hardcoded secrets in core and respects opt-in presets", () => {
	const secretPayload = {
		tool_input: {
			file_path: "src/app.js",
			content: j(
				'const token = "',
				"ghp",
				'_1234567890abcdef1234567890abcdef1234";',
			),
		},
	};
	const blocked = evaluateWrite(secretPayload, PROFILES.standard);
	assert.strictEqual(blocked.hookSpecificOutput.permissionDecision, "deny");
	assert.match(
		blocked.hookSpecificOutput.permissionDecisionReason,
		/dlp-guard/,
	);

	// Preset conciseSte is OFF by default, appends prompt hint when enabled
	const promptPayload = { session_id: "s0", prompt: "Build a layout" };
	assert.strictEqual(evaluatePrompt(promptPayload, PROFILES.standard), null);
	const withConcise = deepMerge(PROFILES.standard, {
		presets: { conciseSte: true },
	});
	const conciseNote = evaluatePrompt(promptPayload, withConcise);
	assert.strictEqual(
		conciseNote.hookSpecificOutput.hookEventName,
		"UserPromptSubmit",
	);
	assert.match(
		conciseNote.hookSpecificOutput.additionalContext,
		/preset:concise-ste/,
	);

	// Preset noEmDash is OFF by default, blocks U+2014 when enabled
	const dashPayload = {
		tool_input: { file_path: "docs/note.md", content: "Hello \u2014 world" },
	};
	assert.strictEqual(evaluateWrite(dashPayload, PROFILES.standard), null);
	const withNoDash = deepMerge(PROFILES.standard, {
		presets: { noEmDash: true },
	});
	const dashDeny = evaluateWrite(dashPayload, withNoDash);
	assert.strictEqual(dashDeny.hookSpecificOutput.permissionDecision, "deny");
	assert.match(
		dashDeny.hookSpecificOutput.permissionDecisionReason,
		/no-em-dash/,
	);
});

test("Go-Gate spawn-guard opens on user go-word and allows read-only Explore agents", () => {
	const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "shadibrain-gate-"));
	const prev = process.env.SHADIBRAIN_HOME;
	process.env.SHADIBRAIN_HOME = tmpHome;
	try {
		const cfg = PROFILES.full; // goGate: true
		// Read-only explore agent allowed even when closed
		assert.strictEqual(
			evaluateSpawn(
				{ session_id: "s1", tool_input: { subagent_type: "Explore" } },
				cfg,
			),
			null,
		);
		// Build agent blocked before go-word
		const d = evaluateSpawn(
			{ session_id: "s1", tool_input: { subagent_type: "build" } },
			cfg,
		);
		assert.strictEqual(d.hookSpecificOutput.permissionDecision, "deny");
		// User gives go-word
		evaluatePrompt({ session_id: "s1", prompt: "Proceed and ship it." }, cfg);
		assert.strictEqual(
			evaluateSpawn(
				{ session_id: "s1", tool_input: { subagent_type: "build" } },
				cfg,
			),
			null,
		);
	} finally {
		if (prev === undefined) delete process.env.SHADIBRAIN_HOME;
		else process.env.SHADIBRAIN_HOME = prev;
		fs.rmSync(tmpHome, { recursive: true, force: true });
	}
});

test("SubagentStop verification gate flags unverified claims and passes verified reports", () => {
	const unverified = evaluateStop(
		{
			last_assistant_message:
				"I have implemented the new authentication middleware and updated all routes cleanly.",
		},
		PROFILES.standard,
	);
	assert.ok(unverified && unverified.systemMessage.includes("verify-gate"));

	const verified = evaluateStop(
		{
			last_assistant_message:
				"Implemented auth middleware. Verified: npm test (exit code 0, 24 passed).",
		},
		PROFILES.standard,
	);
	assert.strictEqual(verified, null);
});
