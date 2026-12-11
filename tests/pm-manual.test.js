// Seam tests for pm-manual frontmatter enforcement, reversible transitions,
// corruption recovery, CLI flag handling, and doctor integration.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const pmManual = require("../src/core/pm-manual");
const { runDoctor } = require("../src/core/doctor");

const SCRIPT = path.resolve(__dirname, "..", "src", "core", "pm-manual.js");
const CLI = path.resolve(__dirname, "..", "bin", "shadibrain.js");
const FLAG_LINE = "disable-model-invocation: true";

const BODY = "# Title\n\nBody with --- inside.\n\n---\nnot frontmatter\n";
const V = "cache/pm-skills/pm-a/1.0.0";
const SKILL_ONE = `${V}/skills/one/SKILL.md`;
const PLAIN = `${V}/commands/plain.md`;
const CRLF = `${V}/commands/crlf.md`;
const THREE = `${V}/skills/three/SKILL.md`;
const SPACED = `${V}/skills/spaced/SKILL.md`;
const QUOTED = `${V}/skills/quoted/SKILL.md`;
const UPPER = `${V}/skills/upper/SKILL.md`;
const README = `${V}/README.md`;
const MARKET = "marketplaces/pm-skills/pm-a/skills/market/SKILL.md";

const FILES = {
	[SKILL_ONE]: `---\nname: one\ndescription: "x"\n---\n${BODY}`,
	[`${V}/skills/two/SKILL.md`]: `---\nname: two\n${FLAG_LINE}\n---\n${BODY}`,
	[PLAIN]: BODY,
	[CRLF]: "---\r\ndescription: y\r\n---\r\n# C\r\nbody\r\n",
	[THREE]: `---\nname: three\ndisable-model-invocation: false\n---\n${BODY}`,
	[SPACED]: `---\nname: spaced\ndisable-model-invocation : false\n---\n${BODY}`,
	[QUOTED]: `---\nname: quoted\ndisable-model-invocation: "true"\n---\n${BODY}`,
	[UPPER]: `---\nname: upper\ndisable-model-invocation: True # note\n---\n${BODY}`,
	[README]: "not a skill, never touched\n",
	[MARKET]: `---\nname: market\n---\n${BODY}`,
};

const TOTAL = 8;
const MISSING = 6;

function tmpDir(t, prefix) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function seedFiles(plugins) {
	for (const [rel, text] of Object.entries(FILES)) {
		const f = path.join(plugins, rel);
		fs.mkdirSync(path.dirname(f), { recursive: true });
		fs.writeFileSync(f, text);
	}
}

function mkPlugins(t) {
	const root = tmpDir(t, "sb-pm-manual-");
	seedFiles(root);
	return root;
}

function runDirect(root, ...flags) {
	return spawnSync(process.execPath, [SCRIPT, ...flags, root], {
		encoding: "utf8",
		windowsHide: true,
	});
}

const read = (root, rel) => fs.readFileSync(path.join(root, rel), "utf8");

test("--check exits 1 and lists files missing the flag, writes nothing", (t) => {
	const root = mkPlugins(t);
	const r = runDirect(root, "--check");
	assert.equal(r.status, 1, r.stdout + r.stderr);
	assert.match(r.stdout, new RegExp(`${MISSING} of ${TOTAL} files missing`));
	assert.equal(read(root, SKILL_ONE), FILES[SKILL_ONE]);
});

test("apply sets the flag in cache only, preserves formatting, and is idempotent", (t) => {
	const root = mkPlugins(t);
	const r = runDirect(root);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, new RegExp(`changed ${MISSING} of ${TOTAL} files`));

	assert.equal(
		read(root, SKILL_ONE),
		`---\nname: one\ndescription: "x"\n${FLAG_LINE}\n---\n${BODY}`,
	);
	assert.equal(read(root, PLAIN), `---\n${FLAG_LINE}\n---\n${BODY}`);
	assert.equal(
		read(root, CRLF),
		`---\r\ndescription: y\r\n${FLAG_LINE}\r\n---\r\n# C\r\nbody\r\n`,
	);
	assert.equal(
		read(root, THREE),
		`---\nname: three\n${FLAG_LINE}\n---\n${BODY}`,
	);
	assert.equal(
		read(root, SPACED),
		`---\nname: spaced\n${FLAG_LINE}\n---\n${BODY}`,
	);
	assert.equal(
		read(root, QUOTED),
		`---\nname: quoted\n${FLAG_LINE}\n---\n${BODY}`,
	);
	assert.equal(read(root, UPPER), FILES[UPPER]);
	assert.equal(read(root, README), FILES[README]);
	assert.equal(read(root, MARKET), FILES[MARKET]);

	const second = runDirect(root);
	assert.equal(second.status, 0);
	assert.match(second.stdout, new RegExp(`changed 0 of ${TOTAL} files`));
	assert.equal(
		fs.readdirSync(path.dirname(path.join(root, SKILL_ONE))).length,
		1,
		"atomicWrite must leave no temporary files behind",
	);
});

test("--check exits 0 after apply", (t) => {
	const root = mkPlugins(t);
	assert.equal(runDirect(root).status, 0);
	const r = runDirect(root, "--check");
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.match(r.stdout, new RegExp(`0 of ${TOTAL} files missing`));
});

test("reversible --auto transition removes flag without corrupting frontmatter and re-apply restores it", (t) => {
	const root = mkPlugins(t);
	assert.equal(pmManual.run(root).changed.length, MISSING);

	const autoRes = pmManual.run(root, { mode: "auto" });
	assert.equal(autoRes.errors.length, 0);
	assert.equal(autoRes.changed.length, TOTAL);
	assert.equal(pmManual.hasManualFlag(read(root, SKILL_ONE)), false);
	assert.match(read(root, SKILL_ONE), /name: one\ndescription: "x"/);

	// Re-applying manual mode restores every file cleanly
	const restoreRes = pmManual.run(root, { mode: "manual" });
	assert.equal(restoreRes.changed.length, TOTAL);
	assert.equal(pmManual.hasManualFlag(read(root, SKILL_ONE)), true);
});

test("preserves UTF-8 BOM and safely recovers unclosed or empty frontmatter without losing body", () => {
	const bom = String.fromCharCode(0xfeff);
	const withBom = `${bom}---\nname: bom-skill\n---\n# Body\n`;
	const bomNext = pmManual.withFlag(withBom);
	assert.equal(
		bomNext,
		`${bom}---\nname: bom-skill\n${FLAG_LINE}\n---\n# Body\n`,
	);
	assert.equal(pmManual.withFlag(bomNext), null);

	const emptyFm = "---\n---\n# Empty FM\n";
	assert.equal(
		pmManual.withFlag(emptyFm),
		`---\n${FLAG_LINE}\n---\n# Empty FM\n`,
	);

	const unclosedFm = "---\nname: broken\n# Forgot closing fence\n";
	const recovered = pmManual.withFlag(unclosedFm);
	assert.equal(recovered, `---\n${FLAG_LINE}\n---\n${unclosedFm}`);
	assert.equal(pmManual.hasManualFlag(recovered), true);
});

test("multi-plugin selection supports custom --plugin and --all-plugins", (t) => {
	const root = mkPlugins(t);
	const customSkill = path.join(
		root,
		"cache",
		"other-pack",
		"1.0.0",
		"SKILL.md",
	);
	fs.mkdirSync(path.dirname(customSkill), { recursive: true });
	fs.writeFileSync(customSkill, "---\nname: other\n---\n# Other\n");

	const customOnly = pmManual.run(root, { plugin: "other-pack" });
	assert.equal(customOnly.total, 1);
	assert.equal(customOnly.changed.length, 1);
	assert.equal(
		pmManual.hasManualFlag(fs.readFileSync(customSkill, "utf8")),
		true,
	);
	// pm-skills was untouched by --plugin other-pack
	assert.equal(pmManual.hasManualFlag(read(root, SKILL_ONE)), false);

	const allRes = pmManual.run(root, { allPlugins: true });
	assert.equal(allRes.total, TOTAL + 1);
	assert.equal(allRes.changed.length, MISSING);
});

test("corrupt cache entry (file where directory expected) reports error and exits 2 without throwing", (t) => {
	const root = tmpDir(t, "sb-pm-corrupt-");
	fs.mkdirSync(path.join(root, "cache"), { recursive: true });
	fs.writeFileSync(
		path.join(root, "cache", "pm-skills"),
		"corrupt-file-not-dir",
	);

	const r = runDirect(root, "--check");
	assert.equal(r.status, 2);
	assert.match(r.stdout, /pm-manual error:/);
});

test("doctor checks pm-skills manual-only flag only when cache exists and warns on corruption", (t) => {
	const claude = tmpDir(t, "sb-pm-doc-");
	fs.writeFileSync(path.join(claude, "settings.json"), "{}");

	// Without pm-skills cache, no pm-manual check noise is added
	const cleanRep = runDoctor({ claudeDir: claude, skipHooks: true });
	assert.equal(
		cleanRep.checks.some((c) => c.name === "pm-skills manual-only flag"),
		false,
	);

	// Seed pm-skills cache: doctor warns until pm-manual applies
	const plugins = path.join(claude, "plugins");
	seedFiles(plugins);
	const warnRep = runDoctor({ claudeDir: claude, skipHooks: true });
	const warnCheck = warnRep.checks.find(
		(c) => c.name === "pm-skills manual-only flag",
	);
	assert.equal(warnCheck.status, "warn");
	assert.match(
		warnCheck.detail,
		new RegExp(`missing on ${MISSING} of ${TOTAL}`),
	);

	pmManual.run(plugins);
	const passRep = runDoctor({ claudeDir: claude, skipHooks: true });
	const passCheck = passRep.checks.find(
		(c) => c.name === "pm-skills manual-only flag",
	);
	assert.equal(passCheck.status, "pass");
});

test("CLI shadibrain pm-manual preserves positional pluginsDir after boolean flags and handles missing dir", (t) => {
	const root = mkPlugins(t);
	const r = spawnSync(
		process.execPath,
		[CLI, "pm-manual", "--check", "--json", root],
		{ encoding: "utf8", windowsHide: true },
	);
	assert.equal(r.status, 1, r.stderr);
	const parsed = JSON.parse(r.stdout);
	assert.equal(parsed.total, TOTAL);
	assert.equal(parsed.changed.length, MISSING);

	const missingDir = path.join(os.tmpdir(), `sb-pm-missing-${Date.now()}`);
	const rMissing = spawnSync(
		process.execPath,
		[CLI, "pm-manual", "--check", "--json", missingDir],
		{ encoding: "utf8", windowsHide: true },
	);
	assert.equal(rMissing.status, 0, rMissing.stderr);
	assert.equal(JSON.parse(rMissing.stdout).total, 0);
});
