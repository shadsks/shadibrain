// Tests for shadibrain graphify-local: JS/TS/Python AST extraction, shortest-path
// BFS, concept explain, incremental mtime/hash cache invalidation, and safe-runner guards.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const g = require("../src/memory/graphify-local");

const CLI = path.resolve(__dirname, "..", "bin", "shadibrain.js");

function tmpDir(t, prefix) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function seedPolyglotRepo(t) {
	const root = tmpDir(t, "sb-graph-repo-");
	const write = (rel, text) => {
		const full = path.join(root, rel);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, text);
	};

	write(
		"src/types.ts",
		[
			"export interface BaseRecord { id: string; }",
			"export interface UserRecord extends BaseRecord { name: string; }",
			"export type RecordId = string;",
			"export class BaseStore {",
			"  load() { return true; }",
			"}",
		].join("\n"),
	);

	write(
		"src/store.ts",
		[
			'import { BaseStore, UserRecord } from "./types";',
			"export class MemoryStore extends BaseStore {",
			"  saveUser(u: UserRecord) { return persistRow(u); }",
			"}",
			"export const persistRow = (row: UserRecord) => row.id;",
		].join("\n"),
	);

	write(
		"src/service.js",
		[
			'const { persistRow } = require("./store");',
			"async function createUser(input) {",
			"  return persistRow(input);",
			"}",
			"function handleRequest(req) {",
			"  return createUser(req);",
			"}",
			"module.exports = { handleRequest, createUser };",
		].join("\n"),
	);

	write(
		"py/core.py",
		[
			"class BaseEngine:",
			"    def compute(self, x):",
			"        return x + 1",
			"",
			"def helper_step(v):",
			"    return v * 2",
		].join("\n"),
	);

	write(
		"py/worker.py",
		[
			"from py.core import BaseEngine, helper_step",
			"",
			"class FastEngine(BaseEngine):",
			"    async def run_job(self, x):",
			"        return helper_step(x)",
		].join("\n"),
	);

	// Ignored directory must never enter the graph
	write("node_modules/fake/index.js", "function ignoredVendorFn() {}\n");

	return root;
}

test("extracts JS, TS, and Python symbols, imports, inheritance, and call edges while skipping node_modules", (t) => {
	const root = seedPolyglotRepo(t);
	const { graph, graphFile, reportFile } = g.buildGraph(root);

	assert.equal(graph.stats.files, 5);
	assert.equal(fs.existsSync(graphFile), true);
	assert.equal(fs.existsSync(reportFile), true);
	assert.equal(
		graph.nodes.some((n) => n.name === "ignoredVendorFn"),
		false,
	);

	const names = new Set(graph.nodes.map((n) => n.name));
	for (const expected of [
		"BaseRecord",
		"UserRecord",
		"RecordId",
		"BaseStore",
		"MemoryStore",
		"persistRow",
		"createUser",
		"handleRequest",
		"BaseEngine",
		"FastEngine",
		"helper_step",
		"run_job",
	]) {
		assert.equal(names.has(expected), true, `missing symbol ${expected}`);
	}

	const hasEdge = (type, fromMatch, toMatch) =>
		graph.edges.some(
			(e) =>
				e.type === type && e.from.includes(fromMatch) && e.to.includes(toMatch),
		);

	assert.equal(
		hasEdge("imports", "file:src/store.ts", "file:src/types.ts"),
		true,
	);
	assert.equal(
		hasEdge("imports", "file:src/service.js", "file:src/store.ts"),
		true,
	);
	assert.equal(
		hasEdge("imports", "file:py/worker.py", "file:py/core.py"),
		true,
	);
	assert.equal(hasEdge("extends", "MemoryStore", "BaseStore"), true);
	assert.equal(hasEdge("extends", "UserRecord", "BaseRecord"), true);
	assert.equal(hasEdge("extends", "FastEngine", "BaseEngine"), true);
	assert.equal(hasEdge("calls", "handleRequest", "createUser"), true);
	assert.equal(hasEdge("calls", "createUser", "persistRow"), true);
	assert.equal(hasEdge("calls", "run_job", "helper_step"), true);
});

test("queryGraph, shortestPath, and explainConcept traverse multi-hop chains and undirected edges", (t) => {
	const root = seedPolyglotRepo(t);
	const { graph } = g.buildGraph(root, { write: false });

	const q = g.queryGraph(graph, "persistRow", { limit: 3 });
	assert.equal(q.hits[0].name, "persistRow");
	assert.ok(q.hits[0].incoming.some((e) => e.name === "createUser"));

	// Directed 2-hop chain: handleRequest -> createUser -> persistRow
	const p = g.shortestPath(graph, "handleRequest", "persistRow");
	assert.equal(p.found, true);
	assert.equal(p.hops, 2);
	assert.deepEqual(
		p.nodes.map((n) => n.name),
		["handleRequest", "createUser", "persistRow"],
	);
	assert.match(g.formatPath(p), /handleRequest .*createUser .*persistRow/);

	// Reverse direction fails directed, succeeds undirected
	const revDir = g.shortestPath(graph, "persistRow", "handleRequest", {
		directed: true,
	});
	assert.equal(revDir.found, false);
	const revUndir = g.shortestPath(graph, "persistRow", "handleRequest", {
		directed: false,
	});
	assert.equal(revUndir.found, true);
	assert.equal(revUndir.hops, 2);

	// Same node returns 0 hops
	const self = g.shortestPath(graph, "FastEngine", "FastEngine");
	assert.equal(self.found, true);
	assert.equal(self.hops, 0);

	// Disconnected across JS and Python subgraphs
	const cross = g.shortestPath(graph, "handleRequest", "FastEngine", {
		directed: false,
	});
	assert.equal(cross.found, false);

	// Concept explain summarizes callers, callees, and inheritance
	const exp = g.explainConcept(graph, "FastEngine");
	assert.equal(exp.found, true);
	assert.equal(exp.extends[0].name, "BaseEngine");
	assert.match(g.formatExplain(exp), /Concept: FastEngine \[class\]/);
});

test("incremental updateGraph reuses mtime hits, hash hits on touch, reparses edits, prunes deletes, and recovers corrupt cache", (t) => {
	const root = seedPolyglotRepo(t);
	const built = g.buildGraph(root);
	assert.equal(built.graph.stats.reparsed, 5);

	// 1. Clean update reuses all 5 files via mtime+size fast path
	const u1 = g.updateGraph(root);
	assert.deepEqual(u1.cache, {
		reused: 5,
		reusedByHash: 0,
		reparsed: 0,
		removed: 0,
	});

	// 2. Touch mtime without changing content triggers hash reuse (zero reparse)
	const svcPath = path.join(root, "src/service.js");
	const future = new Date(Date.now() + 10000);
	fs.utimesSync(svcPath, future, future);
	const u2 = g.updateGraph(root);
	assert.deepEqual(u2.cache, {
		reused: 4,
		reusedByHash: 1,
		reparsed: 0,
		removed: 0,
	});

	// 3. Edit one file and delete another
	fs.appendFileSync(svcPath, "\nfunction addedHelper() { return 42; }\n");
	fs.unlinkSync(path.join(root, "py/worker.py"));
	const u3 = g.updateGraph(root);
	assert.deepEqual(u3.cache, {
		reused: 3,
		reusedByHash: 0,
		reparsed: 1,
		removed: 1,
	});
	assert.equal(
		u3.graph.nodes.some((n) => n.name === "addedHelper"),
		true,
	);
	assert.equal(
		u3.graph.nodes.some((n) => n.name === "FastEngine"),
		false,
	);

	// 4. Corrupt cache file recovers cleanly via full reparse
	fs.writeFileSync(u3.cacheFile, "{corrupt json");
	const u4 = g.updateGraph(root);
	assert.equal(u4.cache.reparsed, 4);
	assert.equal(u4.graph.stats.files, 4);
});

test("local runner safety helpers strip paid *_API_KEY env vars and enforce commit charge ceiling", () => {
	const childEnv = g.buildChildEnv(
		{
			PATH: "/usr/bin",
			OPENAI_API_KEY: "sk-secret",
			ANTHROPIC_API_KEY: "sk-ant-secret",
			GEMINI_API_KEY: "AIza-secret",
			GRAPHIFY_API_KEY: "blocked",
			GRAPHIFY_OUT: "custom-out",
		},
		"local-key-123",
	);
	assert.equal(childEnv.PATH, "/usr/bin");
	assert.equal(childEnv.GRAPHIFY_OUT, "custom-out");
	assert.equal(childEnv.LOCAL_GRAPH_KEY, "local-key-123");
	assert.equal(childEnv.OPENAI_API_KEY, undefined);
	assert.equal(childEnv.ANTHROPIC_API_KEY, undefined);
	assert.equal(childEnv.GEMINI_API_KEY, undefined);
	assert.equal(childEnv.GRAPHIFY_API_KEY, undefined);

	assert.equal(
		g.parseCommitPct("FreeVirtualMemory=2500\nTotalVirtualMemorySize=10000\n"),
		75,
	);
	assert.equal(g.commitAllowed(75), true);
	assert.equal(g.commitAllowed(85), false);
	assert.equal(g.commitAllowed(null), false);

	assert.deepEqual(g.parseTokenCost("Token cost: 1,250 input | 340 output"), {
		input: 1250,
		output: 340,
	});
	assert.equal(
		g.findLabelFailures("[graphify label] no LLM backend configured\nok")
			.length,
		1,
	);
});

test("CLI shadibrain graph build, update, query, path, explain, and stats work end to end", (t) => {
	const root = seedPolyglotRepo(t);
	const run = (...args) =>
		spawnSync(process.execPath, [CLI, "graph", ...args, "--cwd", root], {
			encoding: "utf8",
			windowsHide: true,
		});

	const b = run("build", "--json");
	assert.equal(b.status, 0, b.stderr);
	assert.equal(JSON.parse(b.stdout).stats.files, 5);

	const u = run("update", "--json");
	assert.equal(u.status, 0, u.stderr);
	assert.equal(JSON.parse(u.stdout).stats.reused, 5);

	const q = run("query", "createUser", "--json");
	assert.equal(q.status, 0, q.stderr);
	assert.equal(JSON.parse(q.stdout).hits[0].name, "createUser");

	const p = run("path", "handleRequest", "persistRow", "--json");
	assert.equal(p.status, 0, p.stderr);
	assert.equal(JSON.parse(p.stdout).hops, 2);

	const e = run("explain", "MemoryStore", "--json");
	assert.equal(e.status, 0, e.stderr);
	assert.equal(JSON.parse(e.stdout).extends[0].name, "BaseStore");
});
