#!/usr/bin/env node

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const { matchesProjectPath } = require("./context.js");
const {
	FAKE_SK,
	FAKE_GH,
	FAKE_JWT,
	FAKE_ENV_SK,
	initMemoryDb,
	initEpisodicDb,
	initSymbolsDb,
	initUnifiedDb,
	createFixtures,
} = require("./context-lib/test-fixtures.js");

const CLI = path.join(__dirname, "context.js");

function runCli(args, env = {}) {
	return spawnSync(process.execPath, [CLI, ...args], {
		encoding: "utf8",
		env: { ...process.env, ...env },
	});
}

test("check-schemas inspects fixtures read-only and reports missing DBs cleanly", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-schema-"));
	try {
		const fx = createFixtures(tmp);
		fs.unlinkSync(fx.epiPath);
		const statBefore = fs.statSync(fx.memPath);

		const r = runCli(["check-schemas", "--runtime-dir", fx.runtimeDir]);
		assert.equal(r.status, 0, r.stderr);
		const out = JSON.parse(r.stdout);
		assert.equal(out.read_only, true);
		assert.equal(out.migration_needed, false);

		const bySrc = Object.fromEntries(out.databases.map((d) => [d.source, d]));
		assert.equal(bySrc["legacy-memory"].status, "ok");
		assert.equal(bySrc["legacy-memory"].tables.docs, 5);
		assert.equal(bySrc["legacy-episodic"].status, "skipped");
		assert.equal(bySrc["legacy-episodic"].exists, false);
		assert.equal(bySrc["legacy-symbols"].status, "ok");
		assert.equal(bySrc["unified"].status, "ok");

		assert.equal(fs.existsSync(fx.epiPath), false);
		assert.equal(fs.statSync(fx.memPath).mtimeMs, statBefore.mtimeMs);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("strict project isolation blocks beta, alpha2, alpha-extra, and unscoped rows", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-iso-"));
	try {
		const fx = createFixtures(tmp);
		const r = runCli([
			"retrieve", "--project", "alpha", "--query", "cache",
			"--runtime-dir", fx.runtimeDir, "--include-vault", "--vault-dir", fx.vaultDir,
		]);
		assert.equal(r.status, 0, r.stderr);
		const raw = r.stdout;
		const out = JSON.parse(raw);

		assert.equal(out.project, "alpha");
		assert.ok(out.items.length >= 4, `expected >=4 alpha items, got ${out.items.length}`);
		for (const forbidden of [
			"BETA_ONLY_MARKER", "ALPHA2_ONLY_MARKER", "BETA_EPISODE_MARKER",
			"BETA_SYM_MARKER", "ALPHA_EXTRA_MARKER", "BETA_UNIFIED_MEMORY_MARKER",
			"BETA_LEDGER_MARKER", "unscopedCache", "VAULT_BETA_MARKER",
		]) {
			assert.equal(raw.includes(forbidden), false, `cross-project leak: ${forbidden}`);
		}
		assert.ok(raw.includes("VAULT_ALPHA_MARKER"));
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("vault is opt-in only and rejects path traversal in --vault-scope", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-vault-"));
	try {
		const fx = createFixtures(tmp);
		const rDefault = runCli([
			"--project", "alpha", "--query", "VAULT_ALPHA_MARKER",
			"--runtime-dir", fx.runtimeDir, "--vault-dir", fx.vaultDir,
		]);
		assert.equal(rDefault.status, 0, rDefault.stderr);
		const defaultOut = JSON.parse(rDefault.stdout);
		assert.equal(defaultOut.items.length, 0);
		assert.equal(defaultOut.diagnostics.some((d) => d.source === "vault"), false);

		const rTraversal = runCli([
			"--project", "alpha", "--query", "cache",
			"--runtime-dir", fx.runtimeDir, "--include-vault", "--vault-dir", fx.vaultDir,
			"--vault-scope", "../../outside",
		]);
		assert.equal(rTraversal.status, 2);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("exact deduplication merges duplicate refs and reports duplicate omissions", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-dedup-"));
	try {
		const fx = createFixtures(tmp);
		const r = runCli([
			"--project", "alpha", "--query", "bounded LRU eviction", "--runtime-dir", fx.runtimeDir,
		]);
		assert.equal(r.status, 0, r.stderr);
		const out = JSON.parse(r.stdout);
		const lruItems = out.items.filter((i) => i.content.includes("bounded LRU eviction"));
		assert.equal(lruItems.length, 1);
		assert.ok(lruItems[0].duplicate_refs.length >= 2);
		assert.ok(out.omissions.counts.duplicate >= 2);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("redacts secrets, skips secret files, and never leaks raw tokens", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-dlp-"));
	try {
		const fx = createFixtures(tmp);
		const r = runCli([
			"--project", "alpha", "--query", "cache",
			"--runtime-dir", fx.runtimeDir, "--include-vault", "--vault-dir", fx.vaultDir,
		]);
		assert.equal(r.status, 0, r.stderr);
		const out = JSON.parse(r.stdout);
		for (const leak of [FAKE_SK, FAKE_GH, "alice@privatecorp.io", FAKE_JWT.slice(0, 32), FAKE_ENV_SK]) {
			assert.equal(r.stdout.includes(leak), false, `secret leaked: ${leak}`);
		}
		assert.ok(out.security.redactions >= 1);
		assert.ok(out.security.secret_files_skipped >= 1);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("enforces explicit char budget, preserves constraints verbatim, and emits recovery pointers", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-budget-"));
	try {
		const fx = createFixtures(tmp);
		const r = runCli([
			"--project", "alpha", "--query", "cache", "--runtime-dir", fx.runtimeDir,
			"--budget-chars", "120", "--constraint", "Never touch engines", "--constraint", "Read-only queries only",
		]);
		assert.equal(r.status, 0, r.stderr);
		const out = JSON.parse(r.stdout);

		assert.deepEqual(out.constraints, ["Never touch engines", "Read-only queries only"]);
		assert.ok(out.budget.used_chars <= 120);
		assert.ok(out.omissions.counts.budget >= 1);
		assert.ok(out.recovery.expand_pointers.length >= 1);

		const target = out.recovery.expand_pointers[0];
		const rExp = runCli(["--project", "alpha", "--runtime-dir", fx.runtimeDir, "--expand", target.id]);
		assert.equal(rExp.status, 0, rExp.stderr);
		const expOut = JSON.parse(rExp.stdout);
		assert.equal(expOut.items.length, 1);
		assert.equal(expOut.items[0].id, target.id);
		assert.equal(expOut.items[0].content_hash, target.content_hash);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("changed-only with supplied hashes omits unchanged items and is deterministic across runs", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-hash-"));
	try {
		const fx = createFixtures(tmp);
		const args = ["--project", "alpha", "--query", "cache", "--runtime-dir", fx.runtimeDir];
		const r1 = runCli(args);
		const r2 = runCli(args);
		assert.equal(r1.status, 0, r1.stderr);
		assert.equal(r1.stdout, r2.stdout);

		const hashFile = path.join(tmp, "prev.json");
		fs.writeFileSync(hashFile, r1.stdout);

		const r3 = runCli([...args, "--changed-only", "--hashes", hashFile]);
		assert.equal(r3.status, 0, r3.stderr);
		const out3 = JSON.parse(r3.stdout);
		assert.equal(out3.items.length, 0);
		assert.ok(out3.omissions.counts.unchanged >= 4);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("skips missing, corrupt, and wrong-schema DBs with diagnostics and resists SQLi payloads", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-missing-"));
	try {
		const emptyRuntime = path.join(tmp, "runtime");
		fs.mkdirSync(emptyRuntime, { recursive: true });
		fs.writeFileSync(path.join(emptyRuntime, "symbols.sqlite"), "not a sqlite db");
		const badMem = new DatabaseSync(path.join(emptyRuntime, "memory.sqlite"));
		badMem.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY);");
		badMem.close();

		const r = runCli([
			"--project", "alpha", "--query", `' OR 1=1; DROP TABLE docs; -- "NEAR" * ()`,
			"--runtime-dir", emptyRuntime,
		]);
		assert.equal(r.status, 0, r.stderr);
		const out = JSON.parse(r.stdout);
		assert.equal(out.items.length, 0);
		const bySrc = Object.fromEntries(out.diagnostics.map((d) => [d.source, d]));
		assert.equal(bySrc["legacy-memory"].status, "skipped");
		assert.equal(bySrc["legacy-episodic"].status, "skipped");
		assert.equal(bySrc["legacy-symbols"].status, "error");
		assert.equal(bySrc["unified"].status, "skipped");
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("supports --format text with preserved constraints, source refs, omissions, and diagnostics", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-text-"));
	try {
		const fx = createFixtures(tmp);
		const r = runCli([
			"--project", "alpha", "--query", "cache", "--runtime-dir", fx.runtimeDir,
			"--constraint", "No prompt injection", "--format", "text",
		]);
		assert.equal(r.status, 0, r.stderr);
		for (const heading of ["CONSTRAINTS:", "No prompt injection", "ITEMS:", "OMISSIONS:", "DIAGNOSTICS:"]) {
			assert.ok(r.stdout.includes(heading), `missing ${heading}`);
		}
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("blocks cross-project --expand, isolates hyphenated project names, and exits 2 on bad CLI args", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-edge-"));
	try {
		const fx = createFixtures(tmp);
		const rCross = runCli([
			"--project", "alpha", "--runtime-dir", fx.runtimeDir,
			"--expand", "legacy-symbols:beta/src/cache.js:99:betaCacheLeak",
		]);
		assert.equal(rCross.status, 0, rCross.stderr);
		assert.equal(JSON.parse(rCross.stdout).items.length, 0);

		const rHyph = runCli(["--project", "alpha-extra", "--query", "cache", "--runtime-dir", fx.runtimeDir]);
		assert.equal(rHyph.status, 0, rHyph.stderr);
		const hyphOut = JSON.parse(rHyph.stdout);
		assert.equal(hyphOut.items.length, 1);
		assert.ok(hyphOut.items[0].content.includes("ALPHA_EXTRA_MARKER"));
		assert.equal(rHyph.stdout.includes("getCacheEntry"), false);

		assert.equal(runCli(["--query", "cache"]).status, 2);
		assert.equal(runCli(["--project", "alpha", "--budget-chars", "0"]).status, 2);
		assert.equal(runCli(["--project", "alpha", "--runtime-dir", fx.runtimeDir, "--hashes-json", "{bad-json"]).status, 2);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

// --- Adversarial regression tests (T7b) ---

test("explicit --project-root enforces canonical containment, rejects traversal and out-of-root same names, and preserves tag-only context", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-root-"));
	try {
		const rootAlpha = path.join(tmp, "roots", "alpha");
		const otherAlpha = path.join(tmp, "elsewhere", "alpha");
		const rootBeta = path.join(tmp, "roots", "beta");
		const runtimeDir = path.join(tmp, "runtime");
		for (const d of [path.join(rootAlpha, "src"), path.join(otherAlpha, "src"), path.join(rootBeta, "src"), runtimeDir]) {
			fs.mkdirSync(d, { recursive: true });
		}
		const linkBeta = path.join(rootAlpha, "link_beta");
		fs.symlinkSync(rootBeta, linkBeta, "junction");

		assert.equal(matchesProjectPath(path.join(rootAlpha, "src", "ok.js"), "alpha", rootAlpha), true);
		assert.equal(matchesProjectPath(path.join(otherAlpha, "src", "leak.js"), "alpha", rootAlpha), false);
		assert.equal(matchesProjectPath(`${rootAlpha}/../beta/leak.js`, "alpha", rootAlpha), false);
		assert.equal(matchesProjectPath(path.join(linkBeta, "escape.js"), "alpha", rootAlpha), false);
		assert.equal(matchesProjectPath("alpha/src/relative.js", "alpha", rootAlpha), false);
		assert.equal(matchesProjectPath("/work/alpha/../beta/leak.js", "alpha", ""), false);

		initMemoryDb(path.join(runtimeDir, "memory.sqlite"), [
			{ p: path.join(rootAlpha, "docs", "ok.md"), t: "In root", m: 100, snip: "probe IN_ROOT_DOC_OK" },
			{ p: path.join(otherAlpha, "docs", "leak.md"), t: "Other alpha", m: 101, snip: "probe OUT_OF_ROOT_SAME_NAME_LEAK" },
			{ p: `${rootAlpha}/../beta/leak.md`, t: "Traversal", m: 102, snip: "probe TRAVERSAL_DOC_LEAK" },
			{ p: path.join(linkBeta, "escape.md"), t: "Junction", m: 103, snip: "probe SYMLINK_ESCAPE_LEAK" },
		]);
		initSymbolsDb(
			path.join(runtimeDir, "symbols.sqlite"),
			[{ repo: "alpha", relpath: "src/ok.js", mtime: 100 }],
			[
				{ repo: "alpha", relpath: "src/ok.js", line: 1, kind: "fn", name: "legacyTagSym", sig: "probe LEGACY_TAG_OK" },
				{ repo: "alpha", relpath: "../beta/leak.js", line: 2, kind: "fn", name: "legacyTravSym", sig: "probe LEGACY_TRAVERSAL_LEAK" },
			],
		);
		initUnifiedDb(path.join(runtimeDir, "shadibrain.db"), {
			memory: [
				{ key: "alpha:tag-only", value: "probe TAG_ONLY_SAFE_OK", tags: "project:alpha,probe", updated_at: 200 },
				{ key: path.join(otherAlpha, "secret.md"), value: "probe PATH_KEY_OUT_OF_ROOT_LEAK", tags: "project:alpha", updated_at: 201 },
				{ key: "alpha/../beta/secret", value: "probe TRAVERSAL_KEY_LEAK", tags: "project:alpha", updated_at: 202 },
			],
			ledger: [
				{ id: "alpha:T7", title: "probe LEDGER_TAG_SAFE_OK", status: "open", route: "tests", updated_at: 203 },
			],
			symbols: [
				{ path: path.join(rootAlpha, "src", "ok.js"), name: "inRootSymProbe", kind: "fn", line: 3, mtime: 204 },
				{ path: path.join(otherAlpha, "src", "leak.js"), name: "outOfRootSymProbe", kind: "fn", line: 4, mtime: 205 },
				{ path: `${rootAlpha}/../beta/src/leak.js`, name: "traversalSymProbe", kind: "fn", line: 5, mtime: 206 },
			],
		});

		const r = runCli([
			"retrieve", "--project", "alpha", "--project-root", rootAlpha,
			"--query", "probe", "--runtime-dir", runtimeDir,
		]);
		assert.equal(r.status, 0, r.stderr);
		for (const okMarker of ["IN_ROOT_DOC_OK", "LEGACY_TAG_OK", "TAG_ONLY_SAFE_OK", "LEDGER_TAG_SAFE_OK", "inRootSymProbe"]) {
			assert.ok(r.stdout.includes(okMarker), `expected ${okMarker} to be included`);
		}
		for (const leak of [
			"OUT_OF_ROOT_SAME_NAME_LEAK", "TRAVERSAL_DOC_LEAK", "SYMLINK_ESCAPE_LEAK",
			"LEGACY_TRAVERSAL_LEAK", "PATH_KEY_OUT_OF_ROOT_LEAK", "TRAVERSAL_KEY_LEAK",
			"outOfRootSymProbe", "traversalSymProbe",
		]) {
			assert.equal(r.stdout.includes(leak), false, `out-of-root/traversal leak: ${leak}`);
		}
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("rejects mixed-project episodes, malformed episode lists, and mixed-project unified records", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-mixed-"));
	try {
		const rootAlpha = path.join(tmp, "roots", "alpha");
		const otherAlpha = path.join(tmp, "elsewhere", "alpha");
		const runtimeDir = path.join(tmp, "runtime");
		fs.mkdirSync(rootAlpha, { recursive: true });
		fs.mkdirSync(otherAlpha, { recursive: true });
		fs.mkdirSync(runtimeDir, { recursive: true });

		initEpisodicDb(path.join(runtimeDir, "episodic.sqlite"), [
			{ ts: 100, problem: "mixprobe pure", files: [path.join(rootAlpha, "a.js"), path.join(rootAlpha, "b.js")], solution: "PURE_ALPHA_EPISODE_OK" },
			{ ts: 101, problem: "mixprobe mixed beta", files: [path.join(rootAlpha, "a.js"), "C:/work/beta/b.js"], solution: "MIXED_ALPHA_BETA_LEAK" },
			{ ts: 102, problem: "mixprobe mixed trav", files: [path.join(rootAlpha, "a.js"), `${rootAlpha}/../beta/b.js`], solution: "MIXED_TRAVERSAL_LEAK" },
			{ ts: 103, problem: "mixprobe mixed outroot", files: [path.join(rootAlpha, "a.js"), path.join(otherAlpha, "b.js")], solution: "MIXED_OUT_OF_ROOT_LEAK" },
			{ ts: 104, problem: "mixprobe mixed unscoped", files: [path.join(rootAlpha, "a.js"), "src/unscoped.js"], solution: "MIXED_UNSCOPED_LEAK" },
			{ ts: 105, problem: "mixprobe empty", files: [], solution: "EMPTY_FILES_LEAK" },
			{ ts: 106, problem: "mixprobe broken", files: `["${rootAlpha.replace(/\\/g, "/")}/a.js", broken`, solution: "MALFORMED_JSON_LEAK" },
		]);
		initUnifiedDb(path.join(runtimeDir, "shadibrain.db"), {
			memory: [
				{ key: "alpha:mixed-tags", value: "mixprobe MIXED_MEMORY_TAG_LEAK", tags: "project:alpha,project:beta", updated_at: 200 },
			],
			ledger: [
				{ id: "beta:T55", title: "mixprobe alpha migration MIXED_LEDGER_PREFIX_LEAK", status: "open", route: "tests", updated_at: 201 },
				{ id: "T56", title: "mixprobe prose mentioning alpha UNSCOPED_LEDGER_PROSE_LEAK", status: "open", route: "tests", updated_at: 202 },
			],
		});

		const r = runCli([
			"retrieve", "--project", "alpha", "--project-root", rootAlpha,
			"--query", "mixprobe", "--runtime-dir", runtimeDir,
		]);
		assert.equal(r.status, 0, r.stderr);
		assert.ok(r.stdout.includes("PURE_ALPHA_EPISODE_OK"));
		for (const leak of [
			"MIXED_ALPHA_BETA_LEAK", "MIXED_TRAVERSAL_LEAK", "MIXED_OUT_OF_ROOT_LEAK",
			"MIXED_UNSCOPED_LEAK", "EMPTY_FILES_LEAK", "MALFORMED_JSON_LEAK",
			"MIXED_MEMORY_TAG_LEAK", "MIXED_LEDGER_PREFIX_LEAK", "UNSCOPED_LEDGER_PROSE_LEAK",
		]) {
			assert.equal(r.stdout.includes(leak), false, `mixed-project leak: ${leak}`);
		}
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("structured recovery pointers preserve root, DB, vault, sources, and constraints without shell interpolation", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-rec-"));
	try {
		const rootAlpha = path.join(tmp, "root $(echo safe)", "alpha");
		const otherAlpha = path.join(tmp, "elsewhere", "alpha");
		const customMem = path.join(tmp, "custom-dbs", "mem.sqlite");
		const vaultDir = path.join(tmp, "vault & space");
		fs.mkdirSync(path.dirname(customMem), { recursive: true });
		fs.mkdirSync(rootAlpha, { recursive: true });
		fs.mkdirSync(otherAlpha, { recursive: true });
		fs.mkdirSync(path.join(vaultDir, "scoped", "alpha"), { recursive: true });

		const hugeContent = `recprobe HUGE_DB_ITEM ${"x".repeat(4500)}`;
		initMemoryDb(customMem, [
			{ p: path.join(rootAlpha, "small.md"), t: "Small", m: 300, snip: "recprobe SMALL_INCLUDED" },
			{ p: path.join(rootAlpha, "big $(id).md"), t: "Big", m: 200, snip: hugeContent },
			{ p: path.join(otherAlpha, "out.md"), t: "Out", m: 400, snip: "recprobe OUT_OF_ROOT_NO_LEAK" },
		]);
		fs.writeFileSync(
			path.join(vaultDir, "scoped", "alpha", "note $(whoami).md"),
			"recprobe VAULT_OMITTED_ITEM_CONTENT_LONG_ENOUGH_TO_EXCEED_TINY_BUDGET_LIMIT",
		);

		const constraint = 'Preserve $(echo raw) & "quoted" constraint verbatim';
		const r = runCli([
			"retrieve", "--project", "alpha", "--project-root", rootAlpha,
			"--memory-db", customMem, "--sources", "memory,vault",
			"--include-vault", "--vault-dir", vaultDir, "--vault-scope", "scoped/alpha",
			"--query", "recprobe", "--budget-chars", "40", "--constraint", constraint,
		]);
		assert.equal(r.status, 0, r.stderr);
		const out = JSON.parse(r.stdout);

		assert.equal(r.stdout.includes("OUT_OF_ROOT_NO_LEAK"), false);
		assert.ok(Array.isArray(out.recovery.base_args), "recovery.base_args must be an argv array");
		assert.ok(out.recovery.scope && typeof out.recovery.scope === "object");
		assert.equal(out.recovery.scope.project, "alpha");
		assert.ok(out.recovery.scope.project_root.endsWith("/alpha"));
		assert.deepEqual(out.recovery.scope.sources, ["memory", "vault"]);
		assert.equal(out.recovery.scope.include_vault, true);
		assert.deepEqual(out.recovery.scope.vault_scopes, ["scoped/alpha"]);
		assert.deepEqual(out.recovery.scope.constraints, [constraint]);
		assert.ok(out.recovery.expand_pointers.length >= 2);

		for (const ptr of out.recovery.expand_pointers) {
			assert.equal("command" in ptr, false, "must not emit shell-interpolated command string");
			assert.ok(Array.isArray(ptr.expand_args), "pointer must provide structured expand_args");

			const rRec = runCli([...out.recovery.base_args, ...ptr.expand_args]);
			assert.equal(rRec.status, 0, rRec.stderr);
			const recOut = JSON.parse(rRec.stdout);
			assert.equal(recOut.items.length, 1, `recovery failed for ${ptr.id}`);
			assert.equal(recOut.items[0].id, ptr.id);
			assert.equal(recOut.items[0].content_hash, ptr.content_hash);
			assert.deepEqual(recOut.constraints, [constraint]);
			assert.equal(rRec.stdout.includes("OUT_OF_ROOT_NO_LEAK"), false);
			const diagSources = recOut.diagnostics.map((d) => d.source).sort();
			assert.deepEqual(diagSources, ["legacy-memory", "vault"]);
		}
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("bounds redundant metadata, scopes item_hashes to delivered items, and documents content vs envelope budget", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-bound-"));
	try {
		const runtimeDir = path.join(tmp, "runtime");
		fs.mkdirSync(runtimeDir, { recursive: true });
		const rows = [];
		for (let i = 0; i < 15; i += 1) {
			rows.push({ p: `C:/work/alpha/dup-${i}.md`, t: `Dup ${i}`, m: 1000 - i, snip: "boundprobe EXACT_DUP_CONTENT" });
		}
		for (let i = 0; i < 65; i += 1) {
			rows.push({ p: `C:/work/alpha/u-${String(i).padStart(2, "0")}.md`, t: `Uniq ${i}`, m: 500 - i, snip: `boundprobe unique payload item number ${i} with extra text` });
		}
		initMemoryDb(path.join(runtimeDir, "memory.sqlite"), rows);

		const r = runCli([
			"retrieve", "--project", "alpha", "--query", "boundprobe",
			"--runtime-dir", runtimeDir, "--budget-chars", "100", "--max-items", "2",
		]);
		assert.equal(r.status, 0, r.stderr);
		const out = JSON.parse(r.stdout);

		assert.equal(out.budget.applies_to, "included_item_content");
		assert.ok(out.budget.used_chars <= 100);
		assert.ok(out.budget.metadata_limits.max_duplicate_refs > 0);
		assert.ok(out.budget.metadata_limits.max_omission_items > 0);
		assert.ok(out.budget.metadata_limits.max_expand_pointers > 0);

		const dupItem = out.items.find((i) => i.content.includes("EXACT_DUP_CONTENT"));
		assert.ok(dupItem, "expected deduplicated item to be included");
		assert.ok(dupItem.duplicate_refs.length <= out.budget.metadata_limits.max_duplicate_refs);
		assert.equal(dupItem.duplicate_refs.length + dupItem.duplicate_refs_truncated, 14);

		assert.ok(out.omissions.items.length <= out.budget.metadata_limits.max_omission_items);
		assert.ok(out.omissions.truncated > 0);
		assert.equal(out.omissions.counts.duplicate, 14);
		assert.equal(out.omissions.total, 14 + 64);

		assert.ok(out.recovery.expand_pointers.length <= out.budget.metadata_limits.max_expand_pointers);
		assert.ok(out.recovery.expand_pointers_truncated > 0);
		assert.equal(Object.keys(out.recovery.item_hashes).length, out.items.length);

		// Omitted items must NOT be suppressed on a subsequent --changed-only call with higher budget
		const prevFile = path.join(tmp, "prev.json");
		fs.writeFileSync(prevFile, r.stdout);
		const rNext = runCli([
			"retrieve", "--project", "alpha", "--query", "boundprobe",
			"--runtime-dir", runtimeDir, "--budget-chars", "5000", "--max-items", "10",
			"--changed-only", "--hashes", prevFile,
		]);
		assert.equal(rNext.status, 0, rNext.stderr);
		const nextOut = JSON.parse(rNext.stdout);
		assert.equal(nextOut.omissions.counts.unchanged, out.items.length);
		assert.equal(nextOut.items.length, 10);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("explicit --project-root with non-matching folder name still isolates paths to root and keeps tag-only context", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-customroot-"));
	try {
		const actualRoot = path.join(tmp, "work", "custom-dir");
		const decoyNameDir = path.join(tmp, "elsewhere", "myproj");
		const runtimeDir = path.join(tmp, "runtime");
		for (const d of [actualRoot, decoyNameDir, runtimeDir]) fs.mkdirSync(d, { recursive: true });

		initMemoryDb(path.join(runtimeDir, "memory.sqlite"), [
			{ p: path.join(actualRoot, "readme.md"), t: "Real root", m: 100, snip: "croot CUSTOM_ROOT_DOC_OK" },
			{ p: path.join(decoyNameDir, "readme.md"), t: "Decoy name", m: 101, snip: "croot DECOY_PROJECT_NAME_LEAK" },
		]);
		initUnifiedDb(path.join(runtimeDir, "shadibrain.db"), {
			memory: [
				{ key: "myproj:rule", value: "croot CUSTOM_TAG_OK", tags: "project:myproj", updated_at: 200 },
			],
		});

		const r = runCli([
			"retrieve", "--project", "myproj", "--project-root", actualRoot,
			"--query", "croot", "--runtime-dir", runtimeDir,
		]);
		assert.equal(r.status, 0, r.stderr);
		assert.ok(r.stdout.includes("CUSTOM_ROOT_DOC_OK"));
		assert.ok(r.stdout.includes("CUSTOM_TAG_OK"));
		assert.equal(r.stdout.includes("DECOY_PROJECT_NAME_LEAK"), false);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("redacts source metadata and paths in JSON, text, schema reports, and recovery", (t) => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-paths-"));
	t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
	const root = path.join(tmp, "alpha");
	const vault = path.join(tmp, "notes");
	const dir = path.join(vault, FAKE_GH);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "note.md"), "vault note");
	fs.writeFileSync(path.join(dir, "secret-" + FAKE_SK + ".md"), "hidden");
	initMemoryDb(path.join(tmp, "memory.sqlite"), [
		{ p: path.join(root, FAKE_SK + ".md"), t: "doc", m: 10, snip: "doc note" },
	]);
	initUnifiedDb(path.join(tmp, "shadibrain.db"), {
		ledger: [{ id: "alpha:" + FAKE_GH, title: "task", route: "tests", status: "open", updated_at: 11 }],
		symbols: [{ path: path.join(root, FAKE_GH + ".js"), name: FAKE_SK, kind: "fn", line: 2, mtime: 12 }],
	});
	initSymbolsDb(path.join(tmp, "symbols.sqlite"), [], [
		{ repo: "alpha", relpath: "src/" + FAKE_SK, line: 1, kind: "fn", name: FAKE_GH, sig: "safe" },
	]);
	const args = ["--runtime-dir", tmp, "--project", "alpha", "--project-root", root];
	const extra = ["--include-vault", "--vault-dir", vault, "--vault-scope", FAKE_GH, "--episodic-db", tmp + "/" + FAKE_SK];
	const runs = [
		[...args, ...extra], [...args, ...extra, "--format", "text"], [...args, ...extra, "--budget-chars", "1"],
		["check-schemas", "--runtime-dir", tmp + "/" + FAKE_SK, "--memory-db", tmp + "/" + FAKE_GH],
		[...args, "--project-root", tmp + "/" + FAKE_GH, "--query", FAKE_SK],
		[...args, "--project", FAKE_SK], [...args, "--runtime-dir", tmp + "/" + FAKE_SK],
	];
	for (const argv of runs) {
		const r = runCli(argv);
		assert.equal(r.status, 0, r.stderr);
		assert.equal([FAKE_SK, FAKE_GH].some((value) => r.stdout.includes(value)), false, "metadata leak");
	}
	const { recovery } = JSON.parse(runCli([...args, "--budget-chars", "1"]).stdout);
	assert.equal(recovery.expand_pointers.length, 4);
	for (const ptr of recovery.expand_pointers) {
		const expanded = runCli([...recovery.base_args, ...ptr.expand_args]);
		assert.deepEqual(JSON.parse(expanded.stdout).items.map((x) => x.id), [ptr.id]);
	}
});

test("sensitive memory keys stay opaque through duplicate, included, unchanged and omitted recovery", (t) => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-opaque-"));
	t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
	const root = path.join(tmp, "alpha");
	const rows = [
		["alpha:" + FAKE_SK, "first note"],
		["alpha:" + FAKE_GH, "second note"],
		["alpha:token=duplicateCanary", "second note"],
		["alpha:api_key", "unmarkedCanary"],
		["alpha:plain", "legacy note"],
		[path.join(root, FAKE_SK + ".md"), "root note"],
	];
	initUnifiedDb(path.join(tmp, "shadibrain.db"), {
		memory: rows.map(([key, value], i) => ({ key, value, tags: "project:alpha", updated_at: i })),
	});
	const args = ["--runtime-dir", tmp, "--project", "alpha", "--project-root", root, "--sources", "unified"];
	function retrieve(argv) {
		const r = runCli(argv);
		assert.equal(r.status, 0, r.stderr);
		for (const leak of [FAKE_SK, FAKE_GH, "duplicateCanary", "alpha:api_key", "unmarkedCanary"]) {
			assert.equal(r.stdout.includes(leak), false, "sensitive key or value leaked");
		}
		return JSON.parse(r.stdout);
	}
	const full = retrieve(args);
	assert.equal(full.items.length, 5);
	assert.equal(full.omissions.counts.duplicate, 1);
	assert.equal(Object.keys(full.recovery.item_hashes).length, 5);
	assert.deepEqual(retrieve([...args, "--changed-only", "--hashes-json", JSON.stringify(full)]).items, []);
	const tiny = retrieve([...args, "--budget-chars", "1"]);
	assert.equal(tiny.recovery.expand_pointers.length, 5);
	for (const ptr of tiny.recovery.expand_pointers) {
		const expanded = retrieve([...tiny.recovery.base_args, ...ptr.expand_args]);
		assert.deepEqual(expanded.items.map((x) => x.id), [ptr.id]);
		assert.equal(expanded.items[0].content_hash, ptr.content_hash);
		if (expanded.items[0].content === "root note") {
			assert.deepEqual(retrieve([...args, "--project-root", tmp + "/other", ...ptr.expand_args]).items, []);
		}
	}
	assert.equal(retrieve([...args, "--expand", "unified-memory:alpha:plain"]).items[0].content, "legacy note");
});

test("POSIX root and segment matching preserve case, Windows matching folds case", () => {
	const root = "/tmp/ContextCase/Alpha";
	assert.equal(matchesProjectPath("/tmp/ContextCase/alpha/x", "Alpha", ""), false);
	assert.equal(matchesProjectPath(root + "/x", "Alpha", root), true);
	assert.equal(matchesProjectPath("/tmp/contextcase/Alpha/x", "Alpha", root), false);
	assert.equal(matchesProjectPath("/tmp/ContextCase/alpha/x", "Alpha", root), false);
	assert.equal(matchesProjectPath("C:/WORK/alpha/x", "Alpha", ""), true);
	assert.equal(matchesProjectPath("C:/WORK/alpha/x", "Alpha", "C:/work/Alpha"), true);
	assert.equal(matchesProjectPath("C:../beta/x", "beta", ""), false);
});

test("CLI enforces POSIX case containment across memory, episodic, unified, and recovery", (t) => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-posix-cli-"));
	t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
	const root = "/tmp/ContextCase/Alpha";
	initMemoryDb(path.join(tmp, "memory.sqlite"), [
		{ p: `${root}/docs/ok.md`, t: "Exact case", m: 100, snip: "posixprobe POSIX_DOC_OK" },
		{ p: "/tmp/ContextCase/alpha/docs/bad.md", t: "Lower proj", m: 101, snip: "posixprobe POSIX_LOWER_PROJ_LEAK" },
		{ p: "/tmp/contextcase/Alpha/docs/bad.md", t: "Lower parent", m: 102, snip: "posixprobe POSIX_LOWER_PARENT_LEAK" },
	]);
	initEpisodicDb(path.join(tmp, "episodic.sqlite"), [
		{ ts: 100, problem: "posixprobe ok", files: [`${root}/a.js`], solution: "POSIX_EPI_OK" },
		{ ts: 101, problem: "posixprobe bad", files: [`${root}/a.js`, "/tmp/ContextCase/alpha/b.js"], solution: "POSIX_EPI_CASE_LEAK" },
	]);
	initUnifiedDb(path.join(tmp, "shadibrain.db"), {
		memory: [
			{ key: `${root}/note.md`, value: "posixprobe POSIX_UMEM_OK", tags: "project:Alpha", updated_at: 200 },
			{ key: "/tmp/ContextCase/alpha/note.md", value: "posixprobe POSIX_UMEM_CASE_LEAK", tags: "project:Alpha", updated_at: 201 },
		],
		symbols: [
			{ path: `${root}/src/ok.js`, name: "posixprobeSymOk", kind: "fn", line: 1, mtime: 202 },
			{ path: "/tmp/ContextCase/alpha/src/bad.js", name: "posixprobeSymCaseLeak", kind: "fn", line: 2, mtime: 203 },
		],
	});
	const args = ["--runtime-dir", tmp, "--project", "Alpha", "--project-root", root, "--query", "posixprobe"];
	const r = runCli(args);
	assert.equal(r.status, 0, r.stderr);
	for (const ok of ["POSIX_DOC_OK", "POSIX_EPI_OK", "POSIX_UMEM_OK", "posixprobeSymOk"]) {
		assert.ok(r.stdout.includes(ok), `missing ${ok}`);
	}
	for (const leak of ["POSIX_LOWER_PROJ_LEAK", "POSIX_LOWER_PARENT_LEAK", "POSIX_EPI_CASE_LEAK", "POSIX_UMEM_CASE_LEAK", "posixprobeSymCaseLeak"]) {
		assert.equal(r.stdout.includes(leak), false, `POSIX case leak: ${leak}`);
	}
	const tiny = JSON.parse(runCli([...args, "--budget-chars", "1"]).stdout);
	assert.equal(tiny.recovery.scope.project_root, root);
	assert.equal(tiny.recovery.expand_pointers.length, 4);
	for (const ptr of tiny.recovery.expand_pointers) {
		const exp = runCli([...tiny.recovery.base_args, ...ptr.expand_args]);
		assert.equal(exp.status, 0, exp.stderr);
		assert.deepEqual(JSON.parse(exp.stdout).items.map((x) => x.id), [ptr.id]);
	}
});

test("adjacent and stacked scope markers must all agree", () => {
	const { matchesMemoryRowScope, matchesLedgerRowScope } = require("./context-lib/scope");
	const cases = [
		["[alpha][beta] secret", false],
		["alpha:[beta] secret", false],
		["[alpha]alpha/ [alpha]beta:secret", false],
		["project:alpha[beta] secret", false],
		["alpha:[alpha][beta] secret", false],
		["[Alpha][alpha] note", true],
		["alpha:[alpha] project=alpha note", true],
		["alpha:token:v1", true],
	];
	const expected = cases.map(([, allowed]) => allowed);
	assert.deepEqual(cases.map(([key]) => matchesMemoryRowScope({ key, tags: "alpha" }, "alpha")), expected);
	assert.deepEqual(cases.map(([title]) => matchesLedgerRowScope({ id: "alpha:T", title }, "alpha")), expected);
});

test("rejects conflicting scope markers across keys, tags, IDs, routes and titles", (t) => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-markers-"));
	t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
	const keys = [
		"beta:note", "beta/task", "[beta] note", "project:beta:note", "alpha:note project:beta",
		"[alpha] [beta] note", "[alpha] beta:note", "alpha: [beta] note", "alpha:note project=beta",
	];
	const conflicts = [
		["alpha:T1", "tests", "beta:wrong"],
		["alpha:T2", "tests", "[beta] title"],
		["alpha:T3", "tests", "project:beta task"],
		["alpha:T4", "tests", "beta/task"],
		["beta/task", "alpha:tests", "wrong"],
		["alpha:T6", "beta/tests", "wrong"],
		["alpha:T7", "tests", "alpha:task project:beta"],
		["alpha:T9", "tests", "[alpha] [beta] stacked"],
		["alpha:T10", "tests", "[alpha] beta:stacked"],
		["alpha:T11", "tests", "alpha: [beta] stacked"],
		["alpha:T12", "tests", "project:alpha [beta] stacked"],
		["alpha:T13", "tests", "task project=beta"],
	];
	initUnifiedDb(path.join(tmp, "shadibrain.db"), {
		memory: [
			...keys.map((key, i) => ({ key, tags: "project:alpha", value: "WRONG" + i, updated_at: i })),
			{ key: "alpha:note", tags: "alpha,project:beta/other", value: "WRONG_TAG", updated_at: 20 },
			{ key: "alpha:note2", tags: "project:alpha,project=beta", value: "WRONG_EQ_TAG", updated_at: 21 },
			{ key: "plain", tags: "project:alpha,cache", value: "SAFE_TAG", updated_at: 22 },
		],
		ledger: [...conflicts, ["T8", "tests", "[alpha] SAFE_TITLE"]].map(([id, route, title], i) =>
			({ id, route, title, status: "open", updated_at: i })),
	});
	const args = ["--project", "alpha", "--runtime-dir", tmp, "--sources", "unified"];
	const result = runCli(args);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout).items.map((x) => x.content).sort(), ["SAFE_TAG", "[open] T8: [alpha] SAFE_TITLE"]);
	const blocked = runCli([...args, "--expand", "unified-memory:beta:note", "--expand", "unified-ledger:alpha:T1"]);
	assert.deepEqual(JSON.parse(blocked.stdout).items, []);
});

test("compound sensitive memory keys stay opaque, block query oracle, and keep non-secret token docs", (t) => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-opaque-ext-"));
	t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
	const root = path.join(tmp, "alpha");
	const kApi = ["alpha", "api_key", "prod"].join(":");
	const kPwd = ["alpha", "db_password_v2"].join(":");
	const kSec = ["alpha", "client_secret_prod"].join(":");
	const kCred = ["alpha", "aws_credentials"].join(":");
	const kTok = ["alpha", "token", "v1"].join(":");
	const kEnv = path.join(root, ".env");
	const rows = [
		[kApi, "canaryVal1"],
		[kPwd, "canaryVal2"],
		[kSec, "canaryVal3"],
		[kCred, "canaryVal4"],
		[kTok, "canaryVal5"],
		[kEnv, "canaryVal6"],
		["alpha:token-budget", "SAFE_TOKEN_BUDGET_DOC"],
	];
	initUnifiedDb(path.join(tmp, "shadibrain.db"), {
		memory: rows.map(([key, value], i) => ({ key, value, tags: "project:alpha", updated_at: i })),
	});
	const args = ["--runtime-dir", tmp, "--project", "alpha", "--project-root", root, "--sources", "unified"];
	const r = runCli(args);
	assert.equal(r.status, 0, r.stderr);
	for (const leak of [
		kApi, kPwd, kSec, kCred, kTok, ".env",
		"canaryVal1", "canaryVal2", "canaryVal3", "canaryVal4", "canaryVal5", "canaryVal6",
	]) {
		assert.equal(r.stdout.includes(leak), false, `sensitive key/value leaked: ${leak}`);
	}
	assert.ok(r.stdout.includes("SAFE_TOKEN_BUDGET_DOC"), "non-secret token-budget doc must be preserved");
	const out = JSON.parse(r.stdout);
	assert.ok(out.security.redactions >= 6, `expected >=6 redactions, got ${out.security.redactions}`);
	const oracle = runCli([...args, "--query", "canaryVal1"]);
	assert.equal(oracle.status, 0, oracle.stderr);
	assert.deepEqual(JSON.parse(oracle.stdout).items, [], "query must not act as oracle on redacted secret values");
	const badScope = runCli(["--project", "alpha", "--vault-scope", "../" + FAKE_SK]);
	assert.equal(badScope.status, 2);
	assert.equal(badScope.stderr.includes(FAKE_SK), false, "CLI error stderr must redact secrets");
});
