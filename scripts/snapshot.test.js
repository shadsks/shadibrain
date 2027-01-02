const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { createFixtures, FAKE_SK } = require("./context-lib/test-fixtures");

const { sha256Hex } = require("./context-lib/scope");
const { DatabaseSync } = require("node:sqlite");

function replay(base, delta) {
	assert.equal(delta.mode, "delta");
	assert.equal(delta.prior, base.id);
	const index = new Map([...base.data.items, ...delta.items].map(i => [i.id, i]));
	const data = { ...base.data, ...delta.patch, result: { ...base.data.result, ...delta.patch.result },
		items: delta.order.map(id => index.get(id)) };
	assert.equal(sha256Hex(JSON.stringify(data)), delta.id);
	assert.equal(Buffer.byteLength(JSON.stringify(delta) + "\n"), delta.bytes);
	return data;
}

function mutateMemory(fx) {
	const db = new DatabaseSync(fx.memPath);
	try {
		for (const table of ["docs", "docs_fts"]) {
			db.prepare("DELETE FROM " + table + " WHERE title = ?").run("Alpha token incident");
		}
		db.prepare("UPDATE docs SET snippet = ? WHERE title LIKE ?").run("Updated cache policy", "Alpha cache policy%");
		db.prepare("UPDATE docs_fts SET body = ? WHERE title LIKE ?").run("Updated cache policy", "Alpha cache policy%");
	} finally { db.close(); }
}

function checkCorruption(dir, first, run, retrieve, recover) {
	const stale = structuredClone(first.data);
	stale.items[0].content += " bad";
	const raw = JSON.stringify(stale);
	const badId = sha256Hex(raw);
	fs.writeFileSync(path.join(dir, badId + ".json"), raw);
	run(["--recover", badId], {}, true);
	const file = path.join(dir, first.id + ".json");
	fs.writeFileSync(file + ".tmp", "interrupted");
	assert.deepEqual(run(recover), first);
	fs.appendFileSync(file, " ");
	run(recover, {}, true);
	run([...retrieve, "--prior", first.id, "--changed-only"], {}, true);
}

function fixture(t, flags = {}) {
	const dir = fs.mkdtempSync(path.join(__dirname, "fixture-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const fx = createFixtures(dir);
	const base = ["--project", "alpha", "--project-root", dir, "--store", dir, "--provider", "local"];
	const retrieve = ["--runtime-dir", fx.runtimeDir, "--query", "cache", "--snapshot", "--notes-stdin"];
	function run(args, input = {}, fail = false) {
		const r = spawnSync(process.execPath, ["context.js", ...base, ...args],
			{ encoding: "utf8", input: JSON.stringify(input), cwd: __dirname, env: { ...process.env, ...flags } });
		assert.equal(r.status, fail ? 2 : 0, r.stderr);
		if (fail) return assert.equal(r.stdout, "");
		assert.ok(!r.stdout.includes(FAKE_SK));
		return JSON.parse(r.stdout);
	}
	const pref = { scope: "provider", target: "local", key: "tone", value: "short",
		provenance: "user", confidence: 1, timestamp: "2026-01-01T00:00:00.000Z" };
	return { dir, fx, run, retrieve, pref };
}

test("explicit preference scopes and provenance", t => {
	const { run, retrieve, pref } = fixture(t);
	const args = ["--task", "T1", "--session", "S1"];
	const targets = { global: "*", project: "alpha", provider: "local", task: "T1", session: "S1" };
	const preferences = Object.entries(targets).map(([scope, target]) => ({ ...pref, scope, target }));
	const saved = run([...retrieve, ...args], { preferences });
	assert.deepEqual(saved.data.notes.preferences, preferences);
	run(["--recover", saved.id, ...args, "--task", "T2"], {}, true);
	run(["--recover", saved.id, ...args, "--session", "S2"], {}, true);
	for (const invalid of [{ target: "remote" }, { provenance: "" }, { timestamp: "yesterday" }, { scope: "" }]) {
		run(retrieve, { preferences: [{ ...pref, ...invalid }] }, true);
	}
	run(retrieve, { unknown: ["never drop this"] }, true);
	run(retrieve, { tests: ["a".repeat(1048000)] }, true);
});

test("snapshot CLI roundtrip, isolation, invalidation and bounded delta", t => {
	const { dir, fx, run, retrieve, pref } = fixture(t);
	const notes = { requirements: [FAKE_SK], decisions: ["keep"], rejected: ["rewrite"],
		failures: ["timeout"], tests: ["node"], refs: ["a:1"], unfinished: ["review"], preferences: [pref] };
	const first = run(retrieve, notes);
	assert.ok(first.data.items.length > 0);
	const recover = ["--recover", first.id];
	assert.deepEqual(run(recover), first);
	run([...recover, "--project", "beta"], {}, true);
	run([...recover, "--project-root", fx.runtimeDir], {}, true);
	run([...recover, "--provider", "other"], {}, true);
	run([...retrieve, "--prior", "../bad"], {}, true);
	run(retrieve, { preferences: [{ ...pref, confidence: 2 }] }, true);
	run(retrieve, { tests: ["a".repeat(1100000)] }, true);
	const delta = run([...retrieve, "--prior", first.id, "--changed-only"]);
	assert.equal(delta.mode, "delta");
	assert.deepEqual(delta.items, []);
	assert.ok(delta.bytes < delta.fullBytes);
	const second = run(["--recover", delta.id]);
	assert.deepEqual(replay(first, delta), second.data);
	mutateMemory(fx);
	const changed = run([...retrieve, "--prior", first.id, "--changed-only"]);
	assert.ok(changed.items.some(i => i.content.includes("Updated cache policy")));
	assert.ok(changed.removed.length);
	assert.deepEqual(replay(first, changed), run(["--recover", changed.id]).data);
	assert.deepEqual(second.data.notes, first.data.notes);
	const smaller = run([...retrieve, "--prior", first.id, "--changed-only", "--budget-chars", "1"],
		{ preferences: [{ ...pref, invalidated: true, timestamp: "2026-02-01T00:00:00.000Z" }] });
	const after = run(["--recover", smaller.id]);
	assert.equal(smaller.mode, "full");
	assert.equal(after.data.items.length, 0);
	assert.ok(after.data.notes.preferences[0].invalidated);
	assert.ok(after.data.result.omissions.total > 0);
	assert.deepEqual(run(recover), first);
	t.diagnostic(JSON.stringify({ full: delta.fullBytes, delta: delta.bytes, recovered: second.id,
		changed: changed.bytes, changedFull: changed.fullBytes, removed: changed.removed.length, items: first.data.items.length, reduced: smaller.mode }));
	run([...retrieve, "--prior", smaller.id], { preferences: [pref] }, true);
	checkCorruption(dir, first, run, retrieve, recover);
});


test("recover with whitespace around retrieval root", t => {
 const {dir,run,retrieve} = fixture(t);
 const first = run([...retrieve,"--project-root"," "+dir+" "]);
 assert.deepEqual(run(["--recover",first.id]),first);
 assert.deepEqual(run(["--recover",first.id,"--project-root"," "+dir+" "]),first);
});
for (const [label, corrupt] of [
	["budget limit", d => { d.result.budget.max_chars = "bad"; }],
	["scope source", d => { d.result.recovery.scope.sources.push("unknown"); }],
	["item source", d => { d.items[0].ref.source = d.items[0].source = "unknown"; }],
	["extra item field", d => { d.items[0].extra = true; }],
	["extra ref field", d => { d.items[0].ref.extra = true; }],
	["duplicate ref", d => { d.items[0].duplicate_refs.push({}); }],
	["limits", d => { d.result.budget.metadata_limits.max_duplicate_refs = null; }],
	["diagnostic", d => { d.result.diagnostics[0].matched = -1; }],
	["omission count", d => { d.result.omissions.counts.budget = false; }],
	["pointer", d => { d.result.recovery.expand_pointers.push({}); }],
	["override", d => { d.result.recovery.scope.db_overrides.bad = ""; }],
	["security", d => { d.result.security.redactions = []; }],
	["item metadata", data => { data.items[0].score = "bad"; }],
	["unknown metadata", data => { data.result.extra = true; }],
	["metadata", data => { data.result.read_only = false; }],
	["project", data => { data.result.recovery.scope.project = "other"; }],
	["extra hash", data => { data.result.recovery.item_hashes.fake = sha256Hex("fake"); }],
]) {
	test("reject rehashed snapshot with invalid " + label, t => {
		const { dir, run, retrieve } = fixture(t);
		const { data } = run(retrieve);
		corrupt(data);
		const raw = JSON.stringify(data);
		const id = sha256Hex(raw);
		fs.writeFileSync(path.join(dir, id + ".json"), raw);
		run(["--recover", id], {}, true);
		run([...retrieve, "--prior", id, "--changed-only"], {}, true);
	});
}

test("preference invalidation requires explicit delivery reset", t => {
	const { run, retrieve, pref } = fixture(t, { SB_CONTEXT_DELIVERED: "1", SB_CONTEXT_PREFERENCES: "1" });
	const args = [...retrieve, "--session", "s1"];
	const first = run(args, { preferences: [pref] });
	assert.deepEqual(first.data.result.constraints, [JSON.stringify(pref)]);
	const update = { preferences: [{ ...pref, invalidated: true, timestamp: "2026-02-01T00:00:00.000Z" }] };
	const reset = [...args, "--prior", first.id];
	run([...reset, "--changed-only"], update, true);
	const fresh = run(reset, update);
	assert.deepEqual(fresh.data.result.constraints, []);
	assert.deepEqual(fresh.data.notes.preferences, update.preferences);
	assert.ok(fresh.data.items.length);
	assert.deepEqual(run(["--session", "s1", "--recover", first.id]), first);
	assert.equal(run([...args, "--prior", fresh.id, "--changed-only"]).items.length, 0);
});

test("only a missing snapshot base permits an opt-in fresh capture", t => {
	const { dir, run, retrieve } = fixture(t, { SB_CONTEXT_DELIVERED: "1" });
	const args = [...retrieve, "--session", "retry", "--budget-chars", "1200"];
	const notes = { tests: ["fresh"] };
	const id = "0".repeat(64);
	const delta = [...args, "--prior", id, "--changed-only"];
	const retry = [...delta, "--retry-full"];
	run(delta, notes, true);
	const fresh = run(retry, notes);
	assert.equal(fresh.mode, "full");
	assert.deepEqual(fresh, run(args, notes));
	const warm = [...args, "--prior", fresh.id, "--changed-only"];
	assert.equal(run([...warm, "--retry-full"]).mode, "delta");
	assert.deepEqual(run([...warm, "--retry-full"]), run(warm));
	run([...warm, "--retry-full", "--session", "wrong"], {}, true);
	run([...args, "--retry-full"], {}, true);
	run([...args, "--prior", "../bad", "--changed-only", "--retry-full"], {}, true);
	run([...retry, "--store", path.join(dir, "absent")], {}, true);
	run(retry, { unknown: ["invalid"] }, true);
	const file = path.join(dir, id + ".json");
	fs.writeFileSync(file, "{}");
	run(retry, notes, true);
	fs.unlinkSync(file);
	fs.mkdirSync(file);
	run(retry, notes, true);
});

test("known base recovery cost counts against delta", t => {
	const { dir, fx } = fixture(t);
	const { parseArgs, runRetrieve } = require("./context");
	const { snapshot } = require("./context-lib/snapshot");
	const opts = parseArgs(["--project", "alpha", "--project-root", dir, "--store", dir,
		"--runtime-dir", fx.runtimeDir, "--query", "cache", "--snapshot"]);
	const base = snapshot(opts, runRetrieve);
	const next = recoveryBytes => snapshot({ ...opts, prior: base.id, changedOnly: true, recoveryBytes }, runRetrieve);
	const warm = next(0);
	assert.deepEqual(replay(base, warm), base.data);
	const margin = warm.fullBytes - warm.bytes;
	assert.deepEqual(next(margin - 1), warm);
	assert.deepEqual(next(margin), base);
	assert.deepEqual(next(Buffer.byteLength(JSON.stringify(base) + "\n")), base);
});
