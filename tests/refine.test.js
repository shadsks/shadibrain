// Security, deduplication, threshold, tamper-detection, rollback, and dry-run tests
// for shadibrain refine lesson store. Every test uses an isolated temp root.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const refine = require("../src/core/refine");

const CLI = path.resolve(__dirname, "..", "bin", "shadibrain.js");
const SESSION = "sess-1";
const EVIDENCE = ["docs/STATUS.md:20"];

function tmpRoot(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "sb-refine-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	return root;
}

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const okVault = (id) => `Notes/ShadiBrain/${id}.md`;
const ctxFor = (root, vaultNote = okVault) => ({
	root,
	vaultNote,
	lockWaitMs: 60,
});
const create = (o = {}) => ({
	action: "create",
	kind: "prompt",
	id: "keep-short",
	title: "Keep short",
	content: "Use short sentences.",
	...o,
});
const proposal = (edits, extra = {}) => ({
	summary: "test lesson",
	evidence: EVIDENCE,
	edits,
	...extra,
});

function snap(dir, base = dir, out = {}) {
	if (!fs.existsSync(dir)) return out;
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) snap(p, base, out);
		else out[path.relative(base, p)] = fs.readFileSync(p, "utf8");
	}
	return out;
}

const sessionFile = (root, kind, id) =>
	path.join(root, "session", SESSION, kind, `${id}.md`);
const globalFile = (root, kind, id) =>
	path.join(root, "global", kind, `${id}.md`);
const history = (file) =>
	fs
		.readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l));

function assertRefused(root, p, pattern, opts = {}) {
	const before = snap(root);
	assert.throws(() => refine.apply(ctxFor(root), p, SESSION, opts), pattern);
	assert.deepEqual(snap(root), before, "state changed after refused proposal");
}

test("apply writes session scope only and records before/after history", (t) => {
	const root = tmpRoot(t);
	const row = refine.apply(ctxFor(root), proposal([create()]), SESSION);
	const text = fs.readFileSync(
		sessionFile(root, "prompt", "keep-short"),
		"utf8",
	);
	assert.match(
		text,
		/^---\nid: keep-short\nkind: prompt\ntitle: Keep short\nscope: session:sess-1\nversion: 1\n/,
	);
	assert.match(
		text,
		/source_session: sess-1\nevidence: docs\/STATUS\.md:20\nsha256: [0-9a-f]{64}\n---\nUse short sentences\.\n$/,
	);
	assert.equal(fs.existsSync(path.join(root, "global")), false);
	const [h] = history(path.join(root, "session", SESSION, "history.jsonl"));
	assert.equal(h.rid, row.rid);
	assert.equal(h.edits[0].before, null);
	assert.equal(h.edits[0].after, text);
});

test("dry-run validates thresholds, stale edits, and duplicates without writing to disk", (t) => {
	const root = tmpRoot(t);
	const dry = refine.apply(ctxFor(root), proposal([create()]), SESSION, {
		dryRun: true,
	});
	assert.equal(dry.dryRun, true);
	assert.equal(dry.scope, `session:${SESSION}`);
	assert.equal(dry.edits.length, 1);
	assert.equal(dry.edits[0].hasBefore, false);
	assert.equal(dry.edits[0].hasAfter, true);
	assert.deepEqual(snap(root), {}, "dry-run must leave store untouched");

	// Invalid proposal still fails during dry-run
	assert.throws(
		() =>
			refine.apply(
				ctxFor(root),
				proposal([create({ content: "x".repeat(refine.MAX_CONTENT + 1) })]),
				SESSION,
				{ dryRun: true },
			),
		/1200/,
	);
});

test("dedupe rejects duplicate body content within proposal, session scope, and global scope", (t) => {
	const root = tmpRoot(t);
	const ctx = ctxFor(root);

	// Duplicate within one proposal
	assertRefused(
		root,
		proposal([
			create({ id: "dup-a", content: "Always verify exit codes." }),
			create({ id: "dup-b", content: "  Always verify exit codes.\r\n" }),
		]),
		/duplicate lesson content within proposal/i,
		{ dedupe: true },
	);

	// Apply first lesson, then reject same body under another id
	refine.apply(
		ctx,
		proposal([
			create({ id: "verify-exit", content: "Always verify exit codes." }),
		]),
		SESSION,
		{ dedupe: true },
	);
	assertRefused(
		root,
		proposal([
			create({ id: "verify-exit-copy", content: "Always verify exit codes." }),
		]),
		/duplicate lesson content matches session prompt\/verify-exit/i,
		{ dedupe: true },
	);

	// Promote to global, then verify dedupe catches global duplicate from a new session
	refine.promote(ctx, "verify-exit", SESSION, "go: promote");
	assert.throws(
		() =>
			refine.apply(
				ctx,
				proposal([
					create({ id: "other-copy", content: "Always verify exit codes." }),
				]),
				"sess-2",
				{ dedupe: true },
			),
		/duplicate lesson content matches global prompt\/verify-exit/i,
	);
});

test("update bumps version and rollback restores every file byte for byte", (t) => {
	const root = tmpRoot(t);
	const ctx = ctxFor(root);
	const r1 = refine.apply(ctx, proposal([create()]), SESSION);
	const v1 = fs.readFileSync(sessionFile(root, "prompt", "keep-short"));
	const r2 = refine.apply(
		ctx,
		proposal([
			{
				action: "update",
				kind: "prompt",
				id: "keep-short",
				title: "Keep short",
				before: "Use short sentences.",
				content: "Use short, active sentences.",
			},
		]),
		SESSION,
	);
	assert.match(
		fs.readFileSync(sessionFile(root, "prompt", "keep-short"), "utf8"),
		/version: 2/,
	);
	const back2 = refine.rollback(ctx, r2.rid);
	assert.equal(back2.rollbackOf, r2.rid);
	assert.equal(
		v1.equals(fs.readFileSync(sessionFile(root, "prompt", "keep-short"))),
		true,
	);
	refine.rollback(ctx, r1.rid);
	assert.equal(fs.existsSync(sessionFile(root, "prompt", "keep-short")), false);
	const rows = history(path.join(root, "session", SESSION, "history.jsonl"));
	assert.equal(rows.length, 4);
	assert.equal(rows[3].rollbackOf, r1.rid);
});

test("seeded defects and thresholds are refused with zero filesystem mutation", (t) => {
	const root = tmpRoot(t);
	refine.apply(ctxFor(root), proposal([create()]), SESSION);
	const cases = [
		["kind hook", proposal([create({ kind: "hook" })]), /kind/i],
		["id traversal", proposal([create({ id: "../../hooks/evil" })]), /id/i],
		["id uppercase", proposal([create({ id: "Bad" })]), /id/i],
		[
			"path field on edit",
			proposal([{ ...create({ id: "a-b" }), path: "x" }]),
			/path/i,
		],
		[
			"path field on proposal",
			proposal([create({ id: "a-b" })], { path: "x" }),
			/path/i,
		],
		[
			"scope smuggled",
			proposal([{ ...create({ id: "a-b" }), scope: "global" }]),
			/unknown field/i,
		],
		[
			"reserved prompt id",
			proposal([create({ id: "guardrails" })]),
			/reserved/i,
		],
		[
			"reserved shadibrain id",
			proposal([create({ id: "shadibrain" })]),
			/reserved/i,
		],
		["title with pipe", proposal([create({ title: "a | b" })]), /title/i],
		[
			"title over 80 chars",
			proposal([create({ title: "t".repeat(81) })]),
			/title/i,
		],
		["title with CR", proposal([create({ title: "a\rb" })]), /title/i],
		[
			"evidence with pipe",
			proposal([create()], { evidence: ['"a | b"'] }),
			/evidence/i,
		],
		[
			"weak evidence",
			proposal([create()], { evidence: ["trust me"] }),
			/evidence/i,
		],
		[
			"evidence over 300",
			proposal([create()], { evidence: [`"${"q".repeat(301)}"`] }),
			/300/,
		],
		[
			"content over 1200",
			proposal([create({ content: "x".repeat(1201) })]),
			/1200/,
		],
		[
			"six edits (>5)",
			proposal(
				["a", "b", "c", "d", "e", "f"].map((id) => create({ id: `l-${id}` })),
			),
			/5/,
		],
		["empty edits", proposal([]), /edit/i],
		[
			"subagent-spec frontmatter",
			proposal([
				create({
					kind: "subagent-spec",
					id: "rev",
					content: "\uFEFF---\r\ntools: Read\r\n---\r\nx",
				}),
			]),
			/frontmatter/i,
		],
		[
			"skill-description SKILL.md frontmatter",
			proposal([
				create({
					kind: "skill-description",
					id: "sk",
					content: "  ---\nname: sk\ndescription: x\n---\nbody",
				}),
			]),
			/frontmatter/i,
		],
		[
			"create over existing id",
			proposal([create({ kind: "memory" })]),
			/exists/i,
		],
		[
			"stale update",
			proposal([
				{
					action: "update",
					kind: "prompt",
					id: "keep-short",
					title: "x",
					before: "wrong",
					content: "y",
				},
			]),
			/stale/i,
		],
	];
	for (const [name, p, pattern] of cases) {
		try {
			assertRefused(root, p, pattern);
		} catch (e) {
			e.message = `${name}: ${e.message}`;
			throw e;
		}
	}
	// Plain prose in subagent-spec without --- frontmatter is allowed
	refine.apply(
		ctxFor(root),
		proposal([
			create({
				kind: "subagent-spec",
				id: "rev",
				content: "Model: pick a strong model for large briefs.",
			}),
		]),
		SESSION,
	);
});

test("promote enforces --go gate, vault write safety, tamper detection, and index/show/refineLine verification", (t) => {
	const root = tmpRoot(t);
	const ctx = ctxFor(root);
	refine.apply(
		ctx,
		proposal([
			create(),
			create({ kind: "memory", id: "mem-ste", content: "Prefer concise STE." }),
		]),
		SESSION,
	);

	// Promote without go quote fails cleanly
	assert.throws(() => refine.promote(ctx, "keep-short", SESSION, ""), /go/i);

	// Failing vault write leaves global untouched
	const failingVault = () => {
		throw new Error("EACCES: read-only");
	};
	assert.throws(
		() => refine.promote(ctxFor(root, failingVault), "mem-ste", SESSION, "go"),
		/vault note/i,
	);
	assert.equal(fs.existsSync(globalFile(root, "memory", "mem-ste")), false);

	// Successful memory promote stores vault pointer only
	const mRow = refine.promote(ctx, "mem-ste", SESSION, "go: promote memory");
	assert.equal(mRow.approvedBy, "go: promote memory");
	const mText = fs.readFileSync(globalFile(root, "memory", "mem-ste"), "utf8");
	assert.match(mText, /\n---\nvault:Notes\/ShadiBrain\/mem-ste\.md\n$/);
	assert.doesNotMatch(mText, /Prefer concise STE/);

	// Promote prompt and verify show + refineLine
	refine.promote(ctx, "keep-short", SESSION, "go: promote prompt");
	const idx = path.join(root, "global", "INDEX.md");
	assert.equal(refine.show(ctx, "keep-short", SESSION), "Use short sentences.");
	assert.match(refine.refineLine(idx), /^Refine lessons \(2\):.*keep-short/);

	// Tampering global lesson causes show to refuse and index/refineLine to drop it
	fs.appendFileSync(globalFile(root, "prompt", "keep-short"), "injected\n");
	assert.throws(
		() => refine.show(ctx, "keep-short", SESSION),
		/differs from its history|sha256/i,
	);
	const idxRes = refine.index(ctx);
	assert.deepEqual(
		idxRes.skipped.map((s) => s.id),
		["keep-short"],
	);
	assert.doesNotMatch(refine.refineLine(idx), /keep-short/);
	assert.match(refine.refineLine(idx), /mem-ste/);
});

test("security invariants: path escape, symlink/junction escape, hardlink refusal, stale lock, and forged rollback", (t) => {
	const root = tmpRoot(t);
	const g = path.join(root, "global");
	assert.throws(
		() => refine.resolveTarget(root, g, "prompt", "../../../evil"),
		/outside/i,
	);

	// Symlink / junction escape blocked
	const outside = tmpRoot(t);
	const rootLink = tmpRoot(t);
	fs.symlinkSync(
		outside,
		path.join(rootLink, "session"),
		process.platform === "win32" ? "junction" : "dir",
	);
	assert.throws(
		() => refine.apply(ctxFor(rootLink), proposal([create()]), SESSION),
		/outside/i,
	);
	assert.deepEqual(fs.readdirSync(outside), []);

	// Hardlinked history.jsonl refused
	const ctx = ctxFor(root);
	refine.apply(ctx, proposal([create()]), SESSION);
	const hist = path.join(root, "session", SESSION, "history.jsonl");
	const twin = path.join(root, "twin.jsonl");
	fs.linkSync(hist, twin);
	assert.throws(
		() => refine.apply(ctx, proposal([create({ id: "second-one" })]), SESSION),
		/hard link/i,
	);
	fs.rmSync(twin);

	// Forged global rollback row without approvedBy refused
	fs.mkdirSync(g, { recursive: true });
	const forged = `${JSON.stringify({
		rid: "rforged",
		id: "evil",
		date: "x",
		scope: "global",
		summary: "s",
		evidence: EVIDENCE,
		edits: [
			{
				action: "delete",
				kind: "prompt",
				id: "evil",
				before: "x",
				after: null,
			},
		],
	})}\n`;
	fs.writeFileSync(path.join(g, "history.jsonl"), forged);
	assert.throws(() => refine.rollback(ctx, "rforged"), /approvedBy/i);
	assert.equal(fs.existsSync(globalFile(root, "prompt", "evil")), false);

	// Stale lock recovery
	const dir = path.join(root, "session", "lock-sess");
	fs.mkdirSync(dir, { recursive: true });
	const lock = path.join(dir, ".lock");
	fs.writeFileSync(lock, "old-owner");
	assert.throws(
		() => refine.apply(ctx, proposal([create()]), "lock-sess"),
		/locked/i,
	);
	const old = new Date(Date.now() - refine.LOCK_STALE_MS - 1000);
	fs.utimesSync(lock, old, old);
	refine.apply(ctx, proposal([create()]), "lock-sess");
	assert.equal(fs.existsSync(lock), false);
});

test("refineLine stays bounded <=300 chars and drops duplicate IDs across large index files", (t) => {
	const root = tmpRoot(t);
	const idx = path.join(root, "global", "INDEX.md");
	const ids = Array.from({ length: 40 }, (_, i) => `lesson-number-${i}-long`);
	fs.mkdirSync(path.join(root, "global", "prompt"), { recursive: true });
	for (const id of ids) {
		const body = "Short body.";
		const text = `---\nid: ${id}\nkind: prompt\ntitle: T\nscope: global\nversion: 1\ncreated: x\nupdated: x\nsource_session: s\nevidence: a.md:1\nsha256: ${sha256(body)}\n---\n${body}\n`;
		fs.writeFileSync(globalFile(root, "prompt", id), text);
		fs.appendFileSync(
			path.join(root, "global", "history.jsonl"),
			`${JSON.stringify({ rid: `r-${id}`, id, scope: "global", edits: [{ action: "create", kind: "prompt", id, before: null, after: text }] })}\n`,
		);
	}
	const dupRows = [...ids, ...ids].map(
		(id) => `- ${id} | prompt | T | global/prompt/${id}.md`,
	);
	fs.writeFileSync(idx, `${dupRows.join("\n")}\n`);
	const line = refine.refineLine(idx);
	assert.ok(line.length <= 300, `refineLine was ${line.length} chars`);
	assert.match(line, /^Refine lessons \(40\):/);
});

test("CLI shadibrain refine end-to-end: dry-run, apply, list, promote, show, index, and rollback", (t) => {
	const root = tmpRoot(t);
	const pFile = path.join(root, "proposal.json");
	fs.writeFileSync(pFile, JSON.stringify(proposal([create()])));
	const env = {
		...process.env,
		SHADIBRAIN_REFINE_ROOT: root,
		CLAUDE_CODE_SESSION_ID: "cli-sess",
	};
	const run = (...args) =>
		spawnSync(process.execPath, [CLI, "refine", ...args], {
			env,
			encoding: "utf8",
			windowsHide: true,
		});

	const dry = run("apply", pFile, "--dry-run");
	assert.equal(dry.status, 0, dry.stderr);
	assert.match(dry.stdout, /dry-run valid/);
	assert.equal(
		fs.existsSync(
			path.join(root, "session", "cli-sess", "prompt", "keep-short.md"),
		),
		false,
	);

	const applied = run("apply", pFile, "--dedupe");
	assert.equal(applied.status, 0, applied.stderr);
	const rid = /rid (\S+)/.exec(applied.stdout)[1];

	assert.match(run("list").stdout, /keep-short/);
	assert.notEqual(run("promote", "keep-short").status, 0);
	assert.equal(run("promote", "keep-short", "--go", "go: approved").status, 0);
	assert.equal(run("show", "keep-short").stdout.trim(), "Use short sentences.");
	assert.equal(run("index").status, 0);

	const rb = run("rollback", rid);
	assert.equal(rb.status, 0, rb.stderr);
	assert.equal(
		fs.existsSync(
			path.join(root, "session", "cli-sess", "prompt", "keep-short.md"),
		),
		false,
	);
});
