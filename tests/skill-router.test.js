// Edge-case verification tests for src/core/skill-router.js:
// output cap, byte-identical determinism, prompt-cache safety, custom overrides,
// preset gating, off-switch, unknown events, and malformed SubagentStart payloads.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const HOOK = path.resolve(__dirname, "..", "src", "core", "skill-router.js");
const {
	loadRouterText,
	DEFAULT_ROUTER_TEXT,
} = require("../src/core/skill-router");
const { PROFILES } = require("../src/core/config");

const HOOK_CAP = 9500;

function mkIsolatedHome(t, cfgObj = { profile: "standard" }) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-router-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const sbHome = path.join(dir, "shadibrain");
	fs.mkdirSync(sbHome, { recursive: true });
	const cfgPath = path.join(sbHome, "shadibrain.config.json");
	fs.writeFileSync(cfgPath, JSON.stringify(cfgObj, null, 2));
	return { dir, sbHome, cfgPath };
}

function runHook(args, opts = {}) {
	const env = { ...process.env, ...(opts.env || {}) };
	if (!opts.env || !Object.hasOwn(opts.env, "SHADIBRAIN_SKILL_ROUTER")) {
		delete env.SHADIBRAIN_SKILL_ROUTER;
	}
	const r = spawnSync(process.execPath, [HOOK, ...args], {
		env,
		encoding: "utf8",
		input: opts.input ?? "",
		timeout: 15000,
	});
	assert.equal(r.status, 0, r.stderr);
	return r;
}

test("SessionStart and SubagentStart emit valid JSON, under cap, byte-identical across runs", (t) => {
	const { dir, sbHome, cfgPath } = mkIsolatedHome(t);
	const env = {
		CLAUDE_CONFIG_DIR: dir,
		SHADIBRAIN_HOME: sbHome,
		SHADIBRAIN_CONFIG: cfgPath,
	};
	for (const event of ["SessionStart", "SubagentStart"]) {
		const a = runHook([event], { env }).stdout;
		const b = runHook([event], { env }).stdout;
		assert.equal(a, b, `${event} output must be byte-deterministic`);
		assert.ok(
			a.length > 0 && a.length <= HOOK_CAP,
			`${event}: ${a.length} chars`,
		);
		const parsed = JSON.parse(a);
		assert.equal(parsed.hookSpecificOutput.hookEventName, event);
		assert.match(
			parsed.hookSpecificOutput.additionalContext,
			/^# shadibrain Skill & Booster Router/,
		);
	}
});

test("router text contains no timestamps or counters (prompt-cache safety)", () => {
	const text = loadRouterText(structuredClone(PROFILES.standard));
	assert.doesNotMatch(text, /\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}:\d{2}\b/);
	assert.equal(text, DEFAULT_ROUTER_TEXT);
});

test("router text makes no authorization or unsafe autonomy claims", () => {
	const text = loadRouterText(structuredClone(PROFILES.standard));
	assert.doesNotMatch(
		text,
		/authori[sz]|pre-?approved|without asking|never ask|just do it|auto-?merge|skip (the )?(review|tests|permission)|--no-verify|(?<!never\s)bypass/i,
	);
});

test("custom SKILL-ROUTER.md override strips UTF-8 BOM and CRLF", (t) => {
	const { dir, sbHome, cfgPath } = mkIsolatedHome(t);
	fs.writeFileSync(
		path.join(sbHome, "SKILL-ROUTER.md"),
		"\uFEFF# Custom Router\r\n- Route alpha\r\n",
	);
	const r = runHook(["SessionStart"], {
		env: {
			CLAUDE_CONFIG_DIR: dir,
			SHADIBRAIN_HOME: sbHome,
			SHADIBRAIN_CONFIG: cfgPath,
		},
	});
	const out = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
	assert.equal(out, "# Custom Router\n- Route alpha");
});

test("oversize custom SKILL-ROUTER.md over hook cap emits nothing and warns on stderr", (t) => {
	const { dir, sbHome, cfgPath } = mkIsolatedHome(t, {
		profile: "standard",
		budgets: { hookOutputCapChars: 300 },
	});
	fs.writeFileSync(path.join(sbHome, "SKILL-ROUTER.md"), "x".repeat(500));
	const r = runHook(["SessionStart"], {
		env: {
			CLAUDE_CONFIG_DIR: dir,
			SHADIBRAIN_HOME: sbHome,
			SHADIBRAIN_CONFIG: cfgPath,
		},
	});
	assert.equal(r.stdout, "");
	assert.match(r.stderr, /exceeds cap 300; skipped/);
});

test("opt-in presets append deterministic cues and omit obsidianVault when vaultDir is empty", () => {
	const base = loadRouterText(structuredClone(PROFILES.standard));
	assert.doesNotMatch(base, /Preset \[concise-ste\]/);

	const cfg = structuredClone(PROFILES.standard);
	cfg.presets.conciseSte = true;
	cfg.presets.obsidianVault = true;
	cfg.memory.vaultDir = "";
	const withoutVault = loadRouterText(cfg);
	assert.match(withoutVault, /Preset \[concise-ste\]/);
	assert.doesNotMatch(withoutVault, /Preset \[obsidian-vault\]/);

	cfg.memory.vaultDir = "/tmp/vault";
	const withVault = loadRouterText(cfg);
	assert.match(withVault, /Preset \[obsidian-vault\]/);
});

test("off-switch SHADIBRAIN_SKILL_ROUTER=0 and unknown events emit nothing", (t) => {
	const { dir, sbHome, cfgPath } = mkIsolatedHome(t);
	const baseEnv = {
		CLAUDE_CONFIG_DIR: dir,
		SHADIBRAIN_HOME: sbHome,
		SHADIBRAIN_CONFIG: cfgPath,
	};
	assert.equal(
		runHook(["SessionStart"], {
			env: { ...baseEnv, SHADIBRAIN_SKILL_ROUTER: "0" },
		}).stdout,
		"",
	);
	assert.equal(runHook(["Stop"], { env: baseEnv }).stdout, "");
	assert.equal(runHook([], { env: baseEnv }).stdout, "");
});

test("SubagentStart dynamic mode falls back cleanly on malformed JSON, empty, or BOM input", (t) => {
	const { dir, sbHome, cfgPath } = mkIsolatedHome(t, {
		profile: "full",
		boosters: { enabled: true, dynamicSkillRouter: true },
	});
	const env = {
		CLAUDE_CONFIG_DIR: dir,
		SHADIBRAIN_HOME: sbHome,
		SHADIBRAIN_CONFIG: cfgPath,
	};
	const baseline = runHook(["SubagentStart"], { env, input: "{}" }).stdout;
	assert.match(baseline, /# shadibrain Skill & Booster Router/);
	assert.equal(
		runHook(["SubagentStart"], { env, input: "{not json" }).stdout,
		baseline,
	);
	assert.equal(
		runHook(["SubagentStart"], { env, input: "\uFEFF{}" }).stdout,
		baseline,
	);
});
