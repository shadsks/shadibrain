const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const FAKE_SK = ["sk", "test1234567890abcdef1234"].join("-");
const FAKE_GH = ["ghp", "abcdefghijklmnopqrstuvwxyz1234567890"].join("_");
const FAKE_JWT = [
	["eyJ", "hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"].join(""),
	["eyJ", "zdWIiOiIxMjM0NTY3ODkwIn0"].join(""),
	"abcdefghijklmnop",
].join(".");
const FAKE_ENV_SK = ["sk", "shouldneverberead1234567890abcd"].join("-");

function initMemoryDb(memPath, rows) {
	const db = new DatabaseSync(memPath);
	db.exec(`
		CREATE TABLE docs (
			path TEXT PRIMARY KEY,
			source TEXT NOT NULL,
			title TEXT NOT NULL,
			mtime REAL NOT NULL,
			size INTEGER NOT NULL,
			access_count INTEGER NOT NULL DEFAULT 0,
			last_access REAL NOT NULL DEFAULT 0.0,
			vec TEXT NOT NULL,
			sig TEXT NOT NULL,
			snippet TEXT NOT NULL
		);
		CREATE VIRTUAL TABLE docs_fts USING fts5(
			path UNINDEXED, title, body, tokenize='porter unicode61'
		);
	`);
	const insDoc = db.prepare(
		"INSERT INTO docs (path, source, title, mtime, size, vec, sig, snippet) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
	);
	const insFts = db.prepare(
		"INSERT INTO docs_fts (path, title, body) VALUES (?, ?, ?)",
	);
	for (const r of rows) {
		insDoc.run(r.p, r.s || "vault-references", r.t, r.m, r.snip.length, "[]", "sig", r.snip);
		insFts.run(r.p, r.t, r.snip);
	}
	db.close();
}

function initEpisodicDb(epiPath, rows) {
	const db = new DatabaseSync(epiPath);
	db.exec(`
		CREATE TABLE episodes (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			ts REAL NOT NULL,
			problem TEXT NOT NULL,
			files TEXT NOT NULL,
			solution TEXT NOT NULL,
			tokens_json TEXT NOT NULL
		);
	`);
	const ins = db.prepare(
		"INSERT INTO episodes (ts, problem, files, solution, tokens_json) VALUES (?, ?, ?, ?, ?)",
	);
	for (const r of rows) {
		const filesVal = typeof r.files === "string" ? r.files : JSON.stringify(r.files);
		ins.run(r.ts, r.problem, filesVal, r.solution, "[]");
	}
	db.close();
}

function initSymbolsDb(symPath, metaRows, symRows) {
	const db = new DatabaseSync(symPath);
	db.exec(`
		CREATE TABLE file_meta (
			repo TEXT NOT NULL,
			relpath TEXT NOT NULL,
			mtime REAL NOT NULL,
			PRIMARY KEY (repo, relpath)
		);
		CREATE VIRTUAL TABLE symbols USING fts5(
			repo, relpath, line UNINDEXED, kind, name, sig
		);
	`);
	const insMeta = db.prepare("INSERT INTO file_meta (repo, relpath, mtime) VALUES (?, ?, ?)");
	for (const m of metaRows) insMeta.run(m.repo, m.relpath, m.mtime);
	const insSym = db.prepare(
		"INSERT INTO symbols (repo, relpath, line, kind, name, sig) VALUES (?, ?, ?, ?, ?, ?)",
	);
	for (const s of symRows) insSym.run(s.repo, s.relpath, s.line, s.kind, s.name, s.sig);
	db.close();
}

function initUnifiedDb(uniPath, { memory = [], ledger = [], symbols = [] }) {
	const db = new DatabaseSync(uniPath);
	db.exec(`
		CREATE TABLE symbols (
			path TEXT NOT NULL,
			name TEXT NOT NULL,
			kind TEXT NOT NULL,
			line INTEGER NOT NULL,
			mtime INTEGER NOT NULL,
			PRIMARY KEY(path, name, line)
		);
		CREATE INDEX idx_symbols_name ON symbols(name);
		CREATE TABLE read_hashes (
			path TEXT PRIMARY KEY,
			sha TEXT NOT NULL,
			turn INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		);
		CREATE TABLE memory (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL,
			tags TEXT NOT NULL DEFAULT '',
			updated_at INTEGER NOT NULL
		);
		CREATE TABLE ledger (
			id TEXT PRIMARY KEY,
			title TEXT NOT NULL,
			status TEXT NOT NULL,
			route TEXT NOT NULL DEFAULT '',
			updated_at INTEGER NOT NULL
		);
		CREATE TABLE telemetry (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			event TEXT NOT NULL,
			tool TEXT NOT NULL,
			decision TEXT NOT NULL,
			source TEXT NOT NULL,
			elapsed_us INTEGER NOT NULL,
			ts INTEGER NOT NULL
		);
	`);
	const insMem = db.prepare("INSERT INTO memory (key, value, tags, updated_at) VALUES (?, ?, ?, ?)");
	for (const m of memory) insMem.run(m.key, m.value, m.tags, m.updated_at);
	const insLed = db.prepare("INSERT INTO ledger (id, title, status, route, updated_at) VALUES (?, ?, ?, ?, ?)");
	for (const l of ledger) insLed.run(l.id, l.title, l.status, l.route, l.updated_at);
	const insSym = db.prepare("INSERT INTO symbols (path, name, kind, line, mtime) VALUES (?, ?, ?, ?, ?)");
	for (const s of symbols) insSym.run(s.path, s.name, s.kind, s.line, s.mtime);
	db.close();
}

function seedLegacyFixtures(runtimeDir, vaultDir) {
	const memPath = path.join(runtimeDir, "memory.sqlite");
	initMemoryDb(memPath, [
		{ p: path.join(vaultDir, "References", "sessions", "alpha", "note1.md"), t: "Alpha cache policy", m: 1700000100, snip: "Alpha cache uses bounded LRU eviction for deterministic lookups." },
		{ p: path.join(vaultDir, "References", "sessions", "alpha", "dup.md"), t: "Alpha cache policy copy", m: 1700000050, snip: "Alpha cache uses bounded LRU eviction for deterministic lookups." },
		{ p: path.join(vaultDir, "References", "sessions", "alpha", "secret.md"), t: "Alpha token incident", m: 1700000200, snip: `Cache debug leaked ${FAKE_SK} and ${FAKE_GH} and alice@privatecorp.io` },
		{ p: path.join(vaultDir, "References", "sessions", "beta", "note1.md"), t: "Beta cache policy", m: 1700000300, snip: "BETA_ONLY_MARKER cache secret architecture for project beta." },
		{ p: path.join(vaultDir, "References", "sessions", "alpha2", "note1.md"), t: "Alpha2 cache policy", m: 1700000301, snip: "ALPHA2_ONLY_MARKER must never leak into alpha queries." },
	]);
	const epiPath = path.join(runtimeDir, "episodic.sqlite");
	initEpisodicDb(epiPath, [
		{ ts: 1700000400, problem: "Cache miss spike in alpha router", files: ["C:/work/alpha/src/cache.js"], solution: "Pinned deterministic cache key order in alpha router." },
		{ ts: 1700000500, problem: "Cache miss spike in beta router", files: ["C:/work/beta/src/cache.js"], solution: "BETA_EPISODE_MARKER do not leak into alpha." },
	]);
	const symPath = path.join(runtimeDir, "symbols.sqlite");
	initSymbolsDb(
		symPath,
		[
			{ repo: "alpha", relpath: "src/cache.js", mtime: 1700000100 },
			{ repo: "beta", relpath: "src/cache.js", mtime: 1700000200 },
			{ repo: "alpha-extra", relpath: "src/cache.js", mtime: 1700000200 },
		],
		[
			{ repo: "alpha", relpath: "src/cache.js", line: 12, kind: "fn", name: "getCacheEntry", sig: "function getCacheEntry(key) {" },
			{ repo: "beta", relpath: "src/cache.js", line: 99, kind: "fn", name: "betaCacheLeak", sig: "function betaCacheLeak(BETA_SYM_MARKER) {" },
			{ repo: "alpha-extra", relpath: "src/cache.js", line: 44, kind: "fn", name: "alphaExtraCache", sig: "function alphaExtraCache(ALPHA_EXTRA_MARKER) {" },
		],
	);
	return { memPath, epiPath, symPath };
}

function seedUnifiedAndVaultFixtures(runtimeDir, vaultDir) {
	const uniPath = path.join(runtimeDir, "shadibrain.db");
	initUnifiedDb(uniPath, {
		memory: [
			{ key: "alpha:cache-note", value: "Alpha cache uses bounded LRU eviction for deterministic lookups.", tags: "project:alpha,cache", updated_at: 1700000600 },
			{ key: "beta:cache-note", value: "BETA_UNIFIED_MEMORY_MARKER must not appear for alpha.", tags: "project:beta,cache", updated_at: 1700000700 },
		],
		ledger: [
			{ id: "alpha:T1", title: "Verify alpha cache invariants", status: "open", route: "tests", updated_at: 1700000650 },
			{ id: "beta:T9", title: "BETA_LEDGER_MARKER cache task", status: "open", route: "tests", updated_at: 1700000660 },
		],
		symbols: [
			{ path: "C:/work/alpha/src/cache.js", name: "warmCache", kind: "fn", line: 5, mtime: 1700000620 },
			{ path: "src/unscoped_cache.js", name: "unscopedCache", kind: "fn", line: 1, mtime: 1700000630 },
		],
	});
	fs.writeFileSync(path.join(vaultDir, "Notes", "Superbrain", "Ledger", "alpha.md"), "# Alpha Ledger\nVAULT_ALPHA_MARKER cache invariant documented.\n");
	fs.writeFileSync(path.join(vaultDir, "References", "sessions", "alpha", "session1.md"), `# Session 1\nAlpha cache session with Bearer ${FAKE_JWT}\n`);
	fs.writeFileSync(path.join(vaultDir, "References", "sessions", "alpha", ".env"), `API_KEY=${FAKE_ENV_SK}\n`);
	fs.writeFileSync(path.join(vaultDir, "References", "sessions", "beta", "session1.md"), "# Beta Session\nVAULT_BETA_MARKER must never leak into alpha.\n");
	return uniPath;
}

function createFixtures(rootDir) {
	const runtimeDir = path.join(rootDir, "runtime");
	const vaultDir = path.join(rootDir, "vault");
	fs.mkdirSync(runtimeDir, { recursive: true });
	for (const sub of [
		["Notes", "Superbrain", "Ledger"],
		["References", "sessions", "alpha"],
		["References", "sessions", "beta"],
		["References", "sessions", "alpha2"],
	]) {
		fs.mkdirSync(path.join(vaultDir, ...sub), { recursive: true });
	}
	const legacy = seedLegacyFixtures(runtimeDir, vaultDir);
	const uniPath = seedUnifiedAndVaultFixtures(runtimeDir, vaultDir);
	return { runtimeDir, vaultDir, ...legacy, uniPath };
}

module.exports = {
	FAKE_SK,
	FAKE_GH,
	FAKE_JWT,
	FAKE_ENV_SK,
	initMemoryDb,
	initEpisodicDb,
	initSymbolsDb,
	initUnifiedDb,
	createFixtures,
};
