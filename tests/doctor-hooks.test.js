// Regression tests for doctor-hooks, doctor-budget, skill-desc caps, and route-matrix checks.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const doctor = require("../src/core/doctor");

const DESC_CAP = doctor.SKILL_DESC_MAX_CHARS;
const ALWAYS_BUDGET = doctor.BUDGET_ALWAYS_LOADED;
const SESSION_BUDGET = doctor.BUDGET_SESSION_START;

const wire = (command) => [{ hooks: [{ type: "command", command }] }];
const knowledgeSettings = (ledger, capture) => ({
	hooks: {
		SessionStart: wire(ledger),
		SessionEnd: wire(capture),
		PreCompact: wire(capture),
	},
});

function tmpDir(t, prefix) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function seedSkills(t, skills) {
	const dir = tmpDir(t, "sb-doc-skills-");
	for (const [name, frontmatter] of Object.entries(skills)) {
		fs.mkdirSync(path.join(dir, name), { recursive: true });
		fs.writeFileSync(
			path.join(dir, name, "SKILL.md"),
			`---\n${frontmatter}\n---\nbody\n`,
		);
	}
	return dir;
}

test("auditKnowledgeHooks detects quoted and unquoted script paths and rejects wrong subcommand", () => {
	const quoted = doctor.auditKnowledgeHooks(
		knowledgeSettings(
			'node "C:/opt/shadibrain/src/memory/ledger.js" inject',
			'node "C:/opt/shadibrain/src/core/session-capture.js"',
		),
	);
	assert.equal(quoted.missing.length, 0);
	assert.equal(quoted.ok.length, 3);

	const unquoted = doctor.auditKnowledgeHooks(
		knowledgeSettings(
			"node /home/dev/.claude/shadibrain/ledger.js inject",
			"node /home/dev/.claude/shadibrain/session-capture.js",
		),
	);
	assert.equal(unquoted.missing.length, 0);

	// ledger.js without `inject` must NOT pass
	const wrongArg = doctor.auditKnowledgeHooks(
		knowledgeSettings(
			'node "/opt/shadibrain/ledger.js" list',
			'node "/opt/shadibrain/session-capture.js"',
		),
	);
	assert.equal(wrongArg.missing.length, 1);
	assert.match(wrongArg.missing[0], /ledger\.js hook missing on SessionStart/);

	const empty = doctor.auditKnowledgeHooks({ hooks: {} });
	assert.equal(empty.missing.length, 3);
});

test("budgetWarnings enforces always-loaded and session-start ceilings and flags unmeasurable hooks", () => {
	const base = (always, session, extra = {}) => ({
		alwaysLoadedTotalExcludingSkillListings: always,
		sessionStartTotal: session,
		hookDoctor: 400,
		hookLedgerInject: 400,
		hookRouterSessionStart: 400,
		...extra,
	});

	assert.deepEqual(doctor.budgetWarnings(base(22000, 33000)), []);
	assert.deepEqual(
		doctor.budgetWarnings(base(ALWAYS_BUDGET, SESSION_BUDGET)),
		[],
	);

	const overAlways = doctor.budgetWarnings(base(ALWAYS_BUDGET + 1, 33000));
	assert.equal(overAlways.length, 1);
	assert.match(overAlways[0], /always-loaded/);
	assert.match(overAlways[0], /24,001/);

	const overSession = doctor.budgetWarnings(base(22000, SESSION_BUDGET + 1));
	assert.equal(overSession.length, 1);
	assert.match(overSession[0], /session-start/);
	assert.match(overSession[0], /36,001/);

	const badHook = doctor.budgetWarnings(
		base(22000, 33000, { hookRouterSessionStart: "error: spawn failed" }),
	);
	assert.equal(badHook.length, 1);
	assert.match(badHook[0], /hookRouterSessionStart/);

	// Non-summed key does not trigger warning
	assert.deepEqual(
		doctor.budgetWarnings(
			base(22000, 33000, { hookRouterSubagentStart: "error: ignored" }),
		),
		[],
	);
});

test("skillDescWarnings enforces 1,536-char cap across single-line, quoted, when_to_use, and block scalars", (t) => {
	const dir1 = seedSkills(t, {
		big: `name: big\ndescription: ${"x".repeat(DESC_CAP + 1)}`,
		edge: `name: edge\ndescription: "${"x".repeat(DESC_CAP)}"`,
		ok: "name: ok\ndescription: short",
	});
	const w1 = doctor.skillDescWarnings(dir1);
	assert.equal(w1.length, 1);
	assert.match(w1[0], /big/);
	assert.match(w1[0], new RegExp(String(DESC_CAP + 1)));

	// Block scalar across blank paragraph lines + when_to_use
	const dir2 = seedSkills(t, {
		para: `name: para\ndescription: >\n  ${"a".repeat(800)}\n\n  ${"b".repeat(800)}`,
		both: `name: both\ndescription: ${"a".repeat(800)}\nwhen_to_use: ${"b".repeat(800)}`,
		afterBlank: `name: afterBlank\ndescription: >\n  ${"a".repeat(100)}\n\nwhen_to_use: ${"b".repeat(100)}`,
	});
	const w2 = doctor.skillDescWarnings(dir2);
	assert.equal(w2.length, 2);
	assert.ok(w2.some((line) => line.includes("para") && line.includes("1601")));
	assert.ok(w2.some((line) => line.includes("both") && line.includes("1601")));

	// Block indicators must not count as description characters
	for (const ind of [">2", "|2-", ">-2", "|+", "> # note"]) {
		const dirInd = seedSkills(t, {
			ind: `name: ind\ndescription: ${ind}\n  ${"x".repeat(DESC_CAP)}`,
		});
		assert.deepEqual(doctor.skillDescWarnings(dirInd), []);
	}

	// Unreadable SKILL.md (EISDIR) gives warning, while stray files are silent
	const dirErr = seedSkills(t, { ok: "name: ok\ndescription: short" });
	fs.mkdirSync(path.join(dirErr, "bad", "SKILL.md"), { recursive: true });
	fs.writeFileSync(path.join(dirErr, "notes.txt"), "stray");
	const wErr = doctor.skillDescWarnings(dirErr);
	assert.equal(wErr.length, 1);
	assert.match(wErr[0], /skill bad/);
	assert.match(wErr[0], /EISDIR/);
});

test("routeMatrixCheck validates real matrix and flags missing, corrupt, or empty chains", (t) => {
	assert.match(doctor.routeMatrixCheck().ok, /route-matrix\.json valid/);

	const dir = tmpDir(t, "sb-doc-rm-");
	assert.match(
		doctor.routeMatrixCheck(path.join(dir, "missing.json")).issue,
		/missing/i,
	);

	const badJson = path.join(dir, "bad.json");
	fs.writeFileSync(badJson, "{ broken");
	assert.match(doctor.routeMatrixCheck(badJson).issue, /invalid JSON/i);

	const emptyChain = path.join(dir, "empty.json");
	fs.writeFileSync(
		emptyChain,
		JSON.stringify({ routes: { build: { chain: [] } } }),
	);
	assert.match(doctor.routeMatrixCheck(emptyChain).issue, /empty chains/i);
});
