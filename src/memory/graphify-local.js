#!/usr/bin/env node
// shadibrain zero-API local AST code-graph builder (`src/memory/graphify-local.js`).
// Extracts files, symbols, imports, inheritance, and call edges across JS/TS/Python
// with zero external dependencies and zero LLM API calls. Also preserves safe-runner
// guards (commit-charge ceiling and allowlisted child env stripping paid *_API_KEY vars).

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { atomicWrite } = require("../core/lib");

const GRAPH_VERSION = 1;
const DEFAULT_OUT_DIR = "graphify-out";
const CACHE_FILENAME = ".graph-cache.json";
const COMMIT_MAX_PCT = 85;

const SKIP_DIRS = new Set([
	".git",
	"node_modules",
	"dist",
	"build",
	"coverage",
	".next",
	".nuxt",
	".venv",
	"venv",
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	"graphify-out",
]);

const EXT_LANG = {
	".js": "javascript",
	".mjs": "javascript",
	".cjs": "javascript",
	".jsx": "javascript",
	".ts": "typescript",
	".mts": "typescript",
	".cts": "typescript",
	".tsx": "typescript",
	".py": "python",
};

const CALL_STOPWORDS = new Set([
	"if",
	"for",
	"while",
	"switch",
	"catch",
	"return",
	"throw",
	"typeof",
	"instanceof",
	"new",
	"delete",
	"void",
	"yield",
	"await",
	"import",
	"export",
	"require",
	"function",
	"class",
	"def",
	"elif",
	"except",
	"with",
	"assert",
	"print",
	"len",
	"str",
	"int",
	"float",
	"bool",
	"list",
	"dict",
	"set",
	"tuple",
	"range",
	"super",
	"console",
	"log",
	"push",
	"map",
	"filter",
	"reduce",
	"forEach",
	"slice",
	"join",
	"split",
	"replace",
	"match",
	"test",
	"keys",
	"values",
	"entries",
	"assign",
	"parse",
	"stringify",
	"toString",
]);

const ENV_ALLOW = new Set([
	"PATH",
	"PATHEXT",
	"SYSTEMROOT",
	"WINDIR",
	"COMSPEC",
	"USERPROFILE",
	"APPDATA",
	"LOCALAPPDATA",
	"TEMP",
	"TMP",
	"HOME",
	"PYTHONUTF8",
]);

const FAILURE_RE =
	/^\[graphify label\] (warning: community labeling failed|batch \d+\/\d+ .*failed|batch of \d+ still unparseable|no LLM backend configured)/;
const TOKEN_COST_RE = /Token cost: ([\d,]+) input .* ([\d,]+) output/;

function parseCommitPct(text) {
	const free = Number(
		(/FreeVirtualMemory=(\d+)/.exec(String(text || "")) || [])[1],
	);
	const total = Number(
		(/TotalVirtualMemorySize=(\d+)/.exec(String(text || "")) || [])[1],
	);
	if (!free || !total) return null;
	return Math.round((1 - free / total) * 1000) / 10;
}

function commitAllowed(pct) {
	return typeof pct === "number" && pct < COMMIT_MAX_PCT;
}

function findLabelFailures(text) {
	return String(text || "")
		.split(/\r?\n/)
		.filter((line) => FAILURE_RE.test(line));
}

function parseTokenCost(reportText) {
	const m = TOKEN_COST_RE.exec(String(reportText || ""));
	if (!m) return null;
	const num = (s) => Number(s.replace(/,/g, ""));
	return { input: num(m[1]), output: num(m[2]) };
}

// Allowlisted child env: guarantees no paid *_API_KEY can reach local graph steps.
function buildChildEnv(parentEnv = process.env, localKey = "") {
	const env = {};
	for (const [name, value] of Object.entries(parentEnv)) {
		const upper = name.toUpperCase();
		const graphKnob =
			upper.startsWith("GRAPHIFY_") && !upper.endsWith("_API_KEY");
		if (ENV_ALLOW.has(upper) || graphKnob) env[name] = value;
	}
	if (localKey) env.LOCAL_GRAPH_KEY = localKey;
	return env;
}

function toPosix(p) {
	return p.split(path.sep).join("/");
}

function sha256(text) {
	return crypto.createHash("sha256").update(text).digest("hex");
}

function collectSourceFiles(rootDir, opts = {}) {
	const root = path.resolve(rootDir);
	const maxFiles = opts.maxFiles || 5000;
	const out = [];

	function walk(dir) {
		if (out.length >= maxFiles) return;
		let entries;
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (out.length >= maxFiles) return;
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".")) {
					walk(full);
				}
				continue;
			}
			const ext = path.extname(entry.name).toLowerCase();
			if (EXT_LANG[ext]) {
				out.push({
					abs: full,
					rel: toPosix(path.relative(root, full)),
					lang: EXT_LANG[ext],
				});
			}
		}
	}

	walk(root);
	return out;
}

function extractCallsFromLine(line, definedName) {
	const calls = [];
	const cleaned = line
		.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, " ")
		.replace(/\/\/.*$/, "")
		.replace(/#.*$/, "");
	const re = /\b([A-Za-z_][A-Za-z0-9_]{1,63})\s*\(/g;
	let m;
	while ((m = re.exec(cleaned)) !== null) {
		const name = m[1];
		if (name !== definedName && !CALL_STOPWORDS.has(name)) {
			calls.push(name);
		}
	}
	return calls;
}

function parseJsTs(rel, content) {
	const lines = content.split(/\r?\n/);
	const symbols = [];
	const imports = [];
	const extendsList = [];
	const calls = [];
	let activeSymbol = null;

	const patterns = [
		{
			kind: "class",
			re: /^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)(?:\s+extends\s+([A-Za-z_$][\w$.]*))?/,
		},
		{
			kind: "interface",
			re: /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)(?:\s+extends\s+([A-Za-z_$][\w$.]*))?/,
		},
		{
			kind: "type",
			re: /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/,
		},
		{
			kind: "function",
			re: /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/,
		},
		{
			kind: "function",
			re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
		},
	];

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const lineNo = i + 1;

		const esImp =
			/(?:^|\s)(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/.exec(
				line,
			);
		if (esImp) imports.push({ spec: esImp[1], line: lineNo });

		const cjsRe = /\brequire\(\s*["']([^"']+)["']\s*\)/g;
		let cm;
		while ((cm = cjsRe.exec(line)) !== null) {
			imports.push({ spec: cm[1], line: lineNo });
		}

		let matchedDef = null;
		for (const p of patterns) {
			const m = p.re.exec(line);
			if (m) {
				matchedDef = {
					name: m[1],
					kind: p.kind,
					line: lineNo,
					signature: line.trim().slice(0, 140),
				};
				symbols.push(matchedDef);
				activeSymbol = matchedDef.name;
				if (m[2]) {
					extendsList.push({
						from: matchedDef.name,
						base: m[2].split(".").pop(),
						line: lineNo,
					});
				}
				break;
			}
		}

		for (const callee of extractCallsFromLine(
			line,
			matchedDef ? matchedDef.name : null,
		)) {
			calls.push({ from: activeSymbol || null, to: callee, line: lineNo });
		}
	}

	return { rel, lang: "javascript", symbols, imports, extendsList, calls };
}

function parsePython(rel, content) {
	const lines = content.split(/\r?\n/);
	const symbols = [];
	const imports = [];
	const extendsList = [];
	const calls = [];
	let activeSymbol = null;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const lineNo = i + 1;

		const fromImp = /^\s*from\s+([A-Za-z0-9_.]+)\s+import\s+(.+)$/.exec(line);
		if (fromImp) {
			imports.push({ spec: fromImp[1], line: lineNo });
		} else {
			const plainImp = /^\s*import\s+([A-Za-z0-9_.,\s]+)$/.exec(line);
			if (plainImp) {
				for (const part of plainImp[1].split(",")) {
					const mod = part.trim().split(/\s+/)[0];
					if (mod) imports.push({ spec: mod, line: lineNo });
				}
			}
		}

		let matchedDef = null;
		const cls = /^(\s*)class\s+([A-Za-z_]\w*)(?:\(([^)]*)\))?\s*:/.exec(line);
		if (cls) {
			matchedDef = {
				name: cls[2],
				kind: "class",
				line: lineNo,
				signature: line.trim().slice(0, 140),
			};
			symbols.push(matchedDef);
			activeSymbol = matchedDef.name;
			if (cls[3]) {
				for (const rawBase of cls[3].split(",")) {
					const base = rawBase.trim().split(".").pop();
					if (base && /^[A-Za-z_]\w*$/.test(base)) {
						extendsList.push({ from: matchedDef.name, base, line: lineNo });
					}
				}
			}
		} else {
			const fn = /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(line);
			if (fn) {
				matchedDef = {
					name: fn[2],
					kind: fn[1].length > 0 ? "method" : "function",
					line: lineNo,
					signature: line.trim().slice(0, 140),
				};
				symbols.push(matchedDef);
				activeSymbol = matchedDef.name;
			}
		}

		for (const callee of extractCallsFromLine(
			line,
			matchedDef ? matchedDef.name : null,
		)) {
			calls.push({ from: activeSymbol || null, to: callee, line: lineNo });
		}
	}

	return { rel, lang: "python", symbols, imports, extendsList, calls };
}

function parseSourceFile(fileInfo, content) {
	if (fileInfo.lang === "python") {
		return parsePython(fileInfo.rel, content);
	}
	const parsed = parseJsTs(fileInfo.rel, content);
	parsed.lang = fileInfo.lang;
	return parsed;
}

function resolveImportTarget(fromRel, spec, fileSet) {
	if (!spec) return null;
	if (spec.startsWith(".")) {
		const baseDir = path.posix.dirname(fromRel);
		const joined = path.posix.normalize(path.posix.join(baseDir, spec));
		const candidates = [
			joined,
			`${joined}.js`,
			`${joined}.ts`,
			`${joined}.mjs`,
			`${joined}.cjs`,
			`${joined}.jsx`,
			`${joined}.tsx`,
			`${joined}.py`,
			`${joined}/index.js`,
			`${joined}/index.ts`,
			`${joined}/__init__.py`,
		];
		for (const c of candidates) {
			if (fileSet.has(c)) return `file:${c}`;
		}
		return null;
	}

	// Python dotted module path (e.g. pkg.utils -> pkg/utils.py)
	const dotted = spec.replace(/^\.+/, "").replace(/\./g, "/");
	for (const c of [`${dotted}.py`, `${dotted}/__init__.py`]) {
		if (fileSet.has(c)) return `file:${c}`;
	}
	return null;
}

function assembleGraph(rootDir, parsedFiles, metaExtra = {}) {
	const nodes = [];
	const edges = [];
	const edgeKeys = new Set();
	const fileSet = new Set(parsedFiles.map((f) => f.rel));
	const symbolByName = new Map();

	const addEdge = (from, to, type, line) => {
		if (!from || !to || from === to) return;
		const key = `${from}|${type}|${to}`;
		if (edgeKeys.has(key)) return;
		edgeKeys.add(key);
		edges.push({ from, to, type, line: line || null });
	};

	for (const pf of parsedFiles) {
		const fileId = `file:${pf.rel}`;
		nodes.push({
			id: fileId,
			kind: "file",
			name: path.posix.basename(pf.rel),
			file: pf.rel,
			line: 1,
			lang: pf.lang,
		});

		for (const sym of pf.symbols) {
			const symId = `sym:${pf.rel}#${sym.name}:${sym.line}`;
			nodes.push({
				id: symId,
				kind: sym.kind,
				name: sym.name,
				file: pf.rel,
				line: sym.line,
				lang: pf.lang,
				signature: sym.signature,
			});
			addEdge(fileId, symId, "defines", sym.line);
			const existing = symbolByName.get(sym.name) || [];
			existing.push(symId);
			symbolByName.set(sym.name, existing);
		}
	}

	for (const pf of parsedFiles) {
		const fileId = `file:${pf.rel}`;
		const localSymId = new Map();
		for (const sym of pf.symbols) {
			if (!localSymId.has(sym.name)) {
				localSymId.set(sym.name, `sym:${pf.rel}#${sym.name}:${sym.line}`);
			}
		}

		for (const imp of pf.imports) {
			const targetId = resolveImportTarget(pf.rel, imp.spec, fileSet);
			if (targetId) {
				addEdge(fileId, targetId, "imports", imp.line);
			}
		}

		for (const ext of pf.extendsList) {
			const fromId = localSymId.get(ext.from) || fileId;
			const targets = symbolByName.get(ext.base) || [];
			for (const targetId of targets) {
				addEdge(fromId, targetId, "extends", ext.line);
			}
		}

		for (const call of pf.calls) {
			const fromId = (call.from && localSymId.get(call.from)) || fileId;
			const targets = symbolByName.get(call.to) || [];
			for (const targetId of targets) {
				addEdge(fromId, targetId, "calls", call.line);
			}
		}
	}

	nodes.sort((a, b) => a.id.localeCompare(b.id));
	edges.sort(
		(a, b) =>
			a.from.localeCompare(b.from) ||
			a.type.localeCompare(b.type) ||
			a.to.localeCompare(b.to),
	);

	return {
		version: GRAPH_VERSION,
		generatedAt: new Date().toISOString(),
		root: path.resolve(rootDir),
		stats: {
			files: parsedFiles.length,
			nodes: nodes.length,
			edges: edges.length,
			...metaExtra,
		},
		nodes,
		edges,
	};
}

function renderGraphReport(graph) {
	const degree = new Map();
	for (const e of graph.edges) {
		degree.set(e.from, (degree.get(e.from) || 0) + 1);
		degree.set(e.to, (degree.get(e.to) || 0) + 1);
	}
	const hubs = [...graph.nodes]
		.map((n) => ({ ...n, degree: degree.get(n.id) || 0 }))
		.sort((a, b) => b.degree - a.degree || a.id.localeCompare(b.id))
		.slice(0, 10);

	const lines = [
		"# ShadiBrain Local AST Code Graph Report",
		"",
		`- Generated: ${graph.generatedAt}`,
		`- Files: ${graph.stats.files}`,
		`- Nodes: ${graph.stats.nodes}`,
		`- Edges: ${graph.stats.edges}`,
		"",
		"## Top Hub Nodes",
		"",
	];
	for (const h of hubs) {
		lines.push(
			`- \`${h.name}\` (${h.kind}, ${h.file}:${h.line}) - degree ${h.degree}`,
		);
	}
	return `${lines.join("\n")}\n`;
}

function loadCache(outDir) {
	const cacheFile = path.join(outDir, CACHE_FILENAME);
	if (!fs.existsSync(cacheFile)) return { version: GRAPH_VERSION, files: {} };
	try {
		const parsed = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
		if (
			parsed &&
			parsed.version === GRAPH_VERSION &&
			parsed.files &&
			typeof parsed.files === "object"
		) {
			return parsed;
		}
	} catch {
		// Corrupt cache triggers clean rebuild
	}
	return { version: GRAPH_VERSION, files: {} };
}

function buildGraph(rootDir = process.cwd(), opts = {}) {
	const t0 = Date.now();
	const root = path.resolve(rootDir);
	const outDir = path.resolve(root, opts.outDir || DEFAULT_OUT_DIR);
	const files = collectSourceFiles(root, opts);
	const parsedFiles = [];
	const cacheFiles = {};

	for (const f of files) {
		let content = "";
		let st;
		try {
			st = fs.statSync(f.abs);
			content = fs.readFileSync(f.abs, "utf8");
		} catch {
			continue;
		}
		const parsed = parseSourceFile(f, content);
		parsedFiles.push(parsed);
		cacheFiles[f.rel] = {
			mtimeMs: st.mtimeMs,
			size: st.size,
			sha256: sha256(content),
			parsed,
		};
	}

	const graph = assembleGraph(root, parsedFiles, {
		elapsedMs: Date.now() - t0,
		mode: "full",
		reused: 0,
		reusedByHash: 0,
		reparsed: parsedFiles.length,
		removed: 0,
	});

	const graphFile = path.join(outDir, "graph.json");
	const reportFile = path.join(outDir, "GRAPH_REPORT.md");
	const cacheFile = path.join(outDir, CACHE_FILENAME);
	if (opts.write !== false) {
		atomicWrite(graphFile, JSON.stringify(graph, null, 2));
		atomicWrite(reportFile, renderGraphReport(graph));
		atomicWrite(
			cacheFile,
			JSON.stringify({ version: GRAPH_VERSION, files: cacheFiles }),
		);
	}

	return {
		graph,
		graphFile,
		reportFile,
		cacheFile,
	};
}

function updateGraph(rootDir = process.cwd(), opts = {}) {
	const t0 = Date.now();
	const root = path.resolve(rootDir);
	const outDir = path.resolve(root, opts.outDir || DEFAULT_OUT_DIR);
	const prevCache = loadCache(outDir);
	const files = collectSourceFiles(root, opts);
	const currentSet = new Set(files.map((f) => f.rel));
	const nextCacheFiles = {};
	const parsedFiles = [];

	let reused = 0;
	let reusedByHash = 0;
	let reparsed = 0;

	for (const f of files) {
		let st;
		try {
			st = fs.statSync(f.abs);
		} catch {
			continue;
		}

		const prev = prevCache.files[f.rel];
		if (
			prev &&
			prev.parsed &&
			prev.mtimeMs === st.mtimeMs &&
			prev.size === st.size
		) {
			parsedFiles.push(prev.parsed);
			nextCacheFiles[f.rel] = prev;
			reused++;
			continue;
		}

		let content = "";
		try {
			content = fs.readFileSync(f.abs, "utf8");
		} catch {
			continue;
		}
		const hash = sha256(content);
		if (prev && prev.parsed && prev.sha256 === hash) {
			parsedFiles.push(prev.parsed);
			nextCacheFiles[f.rel] = {
				...prev,
				mtimeMs: st.mtimeMs,
				size: st.size,
			};
			reusedByHash++;
			continue;
		}

		const parsed = parseSourceFile(f, content);
		parsedFiles.push(parsed);
		nextCacheFiles[f.rel] = {
			mtimeMs: st.mtimeMs,
			size: st.size,
			sha256: hash,
			parsed,
		};
		reparsed++;
	}

	let removed = 0;
	for (const rel of Object.keys(prevCache.files)) {
		if (!currentSet.has(rel)) removed++;
	}

	const graph = assembleGraph(root, parsedFiles, {
		elapsedMs: Date.now() - t0,
		mode: "incremental",
		reused,
		reusedByHash,
		reparsed,
		removed,
	});

	const graphFile = path.join(outDir, "graph.json");
	const reportFile = path.join(outDir, "GRAPH_REPORT.md");
	const cacheFile = path.join(outDir, CACHE_FILENAME);
	if (opts.write !== false) {
		atomicWrite(graphFile, JSON.stringify(graph, null, 2));
		atomicWrite(reportFile, renderGraphReport(graph));
		atomicWrite(
			cacheFile,
			JSON.stringify({ version: GRAPH_VERSION, files: nextCacheFiles }),
		);
	}

	return {
		graph,
		graphFile,
		reportFile,
		cacheFile,
		cache: { reused, reusedByHash, reparsed, removed },
	};
}

function loadGraph(rootDir = process.cwd(), opts = {}) {
	const root = path.resolve(rootDir);
	const graphFile = opts.graphFile
		? path.resolve(opts.graphFile)
		: path.join(root, opts.outDir || DEFAULT_OUT_DIR, "graph.json");
	if (!fs.existsSync(graphFile)) return null;
	return JSON.parse(fs.readFileSync(graphFile, "utf8"));
}

function buildAdjacency(graph) {
	const byId = new Map();
	const outgoing = new Map();
	const incoming = new Map();
	const undirected = new Map();

	for (const n of graph.nodes || []) {
		byId.set(n.id, n);
		outgoing.set(n.id, []);
		incoming.set(n.id, []);
		undirected.set(n.id, []);
	}

	for (const e of graph.edges || []) {
		if (!byId.has(e.from) || !byId.has(e.to)) continue;
		outgoing.get(e.from).push(e);
		incoming.get(e.to).push(e);
		undirected.get(e.from).push({ edge: e, next: e.to, dir: "out" });
		undirected.get(e.to).push({ edge: e, next: e.from, dir: "in" });
	}

	return { byId, outgoing, incoming, undirected };
}

function scoreNode(node, rawTerm) {
	const term = String(rawTerm || "")
		.trim()
		.toLowerCase();
	if (!term) return 0;
	const idLow = node.id.toLowerCase();
	const nameLow = node.name.toLowerCase();
	const fileLow = node.file.toLowerCase();
	const sigLow = String(node.signature || "").toLowerCase();

	let score = 0;
	if (idLow === term) score += 200;
	if (nameLow === term) score += 120;
	else if (nameLow.startsWith(term)) score += 70;
	else if (nameLow.includes(term)) score += 45;

	if (fileLow === term || fileLow.endsWith(`/${term}`)) score += 90;
	else if (fileLow.includes(term)) score += 30;

	if (sigLow.includes(term)) score += 15;

	const tokens = term.split(/[^a-z0-9_]+/).filter((t) => t.length >= 2);
	if (tokens.length > 1) {
		let matched = 0;
		for (const tok of tokens) {
			if (
				nameLow.includes(tok) ||
				fileLow.includes(tok) ||
				sigLow.includes(tok)
			) {
				matched++;
				score += 12;
			}
		}
		if (matched === tokens.length) score += 25;
	}

	// Prefer symbols slightly over container file nodes when scores tie
	if (score > 0 && node.kind !== "file") score += 2;
	return score;
}

function queryGraph(graph, term, opts = {}) {
	const limit = opts.limit && opts.limit > 0 ? opts.limit : 10;
	const adj = buildAdjacency(graph);
	const scored = [];

	for (const node of graph.nodes || []) {
		const score = scoreNode(node, term);
		if (score > 0) scored.push({ node, score });
	}

	scored.sort(
		(a, b) => b.score - a.score || a.node.id.localeCompare(b.node.id),
	);

	const hits = scored.slice(0, limit).map(({ node, score }) => ({
		...node,
		score,
		outgoing: (adj.outgoing.get(node.id) || []).slice(0, 8).map((e) => ({
			type: e.type,
			to: e.to,
			name: adj.byId.get(e.to)?.name || e.to,
		})),
		incoming: (adj.incoming.get(node.id) || []).slice(0, 8).map((e) => ({
			type: e.type,
			from: e.from,
			name: adj.byId.get(e.from)?.name || e.from,
		})),
	}));

	return { term, count: hits.length, hits };
}

function resolveNode(graph, term) {
	const q = queryGraph(graph, term, { limit: 1 });
	return q.hits.length ? q.hits[0] : null;
}

function shortestPath(graph, fromTerm, toTerm, opts = {}) {
	const directed = opts.directed !== false;
	const maxDepth = opts.maxDepth && opts.maxDepth > 0 ? opts.maxDepth : 8;
	const adj = buildAdjacency(graph);
	const start = resolveNode(graph, fromTerm);
	const goal = resolveNode(graph, toTerm);

	if (!start || !goal) {
		return {
			found: false,
			reason: !start
				? `source node not found: ${fromTerm}`
				: `target node not found: ${toTerm}`,
			from: start ? start.id : null,
			to: goal ? goal.id : null,
			hops: 0,
			nodes: [],
			edges: [],
		};
	}

	if (start.id === goal.id) {
		return {
			found: true,
			directed,
			from: start.id,
			to: goal.id,
			hops: 0,
			nodes: [adj.byId.get(start.id)],
			edges: [],
		};
	}

	const queue = [{ id: start.id, depth: 0 }];
	const visited = new Set([start.id]);
	const prev = new Map();

	while (queue.length > 0) {
		const cur = queue.shift();
		if (cur.depth >= maxDepth) continue;

		const neighbors = directed
			? (adj.outgoing.get(cur.id) || []).map((e) => ({
					next: e.to,
					edge: e,
					dir: "out",
				}))
			: adj.undirected.get(cur.id) || [];

		for (const step of neighbors) {
			if (visited.has(step.next)) continue;
			visited.add(step.next);
			prev.set(step.next, {
				fromId: cur.id,
				edge: step.edge,
				dir: step.dir,
			});
			if (step.next === goal.id) {
				const pathNodes = [];
				const pathEdges = [];
				let walk = goal.id;
				while (walk) {
					pathNodes.push(adj.byId.get(walk));
					const p = prev.get(walk);
					if (!p) break;
					pathEdges.push({ ...p.edge, dir: p.dir });
					walk = p.fromId;
				}
				pathNodes.reverse();
				pathEdges.reverse();
				return {
					found: true,
					directed,
					from: start.id,
					to: goal.id,
					hops: pathEdges.length,
					nodes: pathNodes,
					edges: pathEdges,
				};
			}
			queue.push({ id: step.next, depth: cur.depth + 1 });
		}
	}

	return {
		found: false,
		directed,
		reason: `no ${directed ? "directed" : "undirected"} path within ${maxDepth} hops`,
		from: start.id,
		to: goal.id,
		hops: 0,
		nodes: [],
		edges: [],
	};
}

function explainConcept(graph, term) {
	const adj = buildAdjacency(graph);
	const target = resolveNode(graph, term);
	if (!target) {
		return { found: false, term, reason: `concept not found: ${term}` };
	}

	const node = adj.byId.get(target.id);
	const outEdges = adj.outgoing.get(node.id) || [];
	const inEdges = adj.incoming.get(node.id) || [];
	const fmtRef = (id) => {
		const n = adj.byId.get(id);
		return n
			? { id: n.id, name: n.name, kind: n.kind, loc: `${n.file}:${n.line}` }
			: { id };
	};

	return {
		found: true,
		term,
		node,
		defines: outEdges
			.filter((e) => e.type === "defines")
			.map((e) => fmtRef(e.to)),
		imports: outEdges
			.filter((e) => e.type === "imports")
			.map((e) => fmtRef(e.to)),
		importedBy: inEdges
			.filter((e) => e.type === "imports")
			.map((e) => fmtRef(e.from)),
		calls: outEdges.filter((e) => e.type === "calls").map((e) => fmtRef(e.to)),
		calledBy: inEdges
			.filter((e) => e.type === "calls")
			.map((e) => fmtRef(e.from)),
		extends: outEdges
			.filter((e) => e.type === "extends")
			.map((e) => fmtRef(e.to)),
		extendedBy: inEdges
			.filter((e) => e.type === "extends")
			.map((e) => fmtRef(e.from)),
	};
}

function formatQuery(res) {
	if (!res.hits.length) return `No graph nodes matched "${res.term}".`;
	const lines = [`Graph query "${res.term}" (${res.count} hit(s)):`];
	for (const h of res.hits) {
		lines.push(
			`- [${h.kind}] ${h.name} (${h.file}:${h.line}) score=${h.score}`,
		);
		if (h.outgoing.length) {
			lines.push(
				`    out: ${h.outgoing.map((e) => `${e.type}->${e.name}`).join(", ")}`,
			);
		}
		if (h.incoming.length) {
			lines.push(
				`    in : ${h.incoming.map((e) => `${e.name}-[${e.type}]`).join(", ")}`,
			);
		}
	}
	return lines.join("\n");
}

function formatPath(res) {
	if (!res.found) return `No path: ${res.reason}`;
	if (res.hops === 0) {
		const n = res.nodes[0];
		return `Same node (0 hops): ${n.name} (${n.file}:${n.line})`;
	}
	const parts = [];
	for (let i = 0; i < res.nodes.length; i++) {
		const n = res.nodes[i];
		parts.push(`${n.name} (${n.file}:${n.line})`);
		if (i < res.edges.length) {
			const e = res.edges[i];
			const arrow = e.dir === "in" ? `<-[${e.type}]-` : `-[${e.type}]->`;
			parts.push(arrow);
		}
	}
	return `Path (${res.hops} hop(s), ${res.directed ? "directed" : "undirected"}):\n  ${parts.join(" ")}`;
}

function formatExplain(res) {
	if (!res.found) return res.reason;
	const n = res.node;
	const lines = [`Concept: ${n.name} [${n.kind}] (${n.file}:${n.line})`];
	if (n.signature) lines.push(`Signature: ${n.signature}`);
	const addSection = (label, arr) => {
		if (!arr.length) return;
		lines.push(`${label} (${arr.length}):`);
		for (const item of arr.slice(0, 12)) {
			lines.push(`  - ${item.name} (${item.loc})`);
		}
	};
	addSection("Defines", res.defines);
	addSection("Imports", res.imports);
	addSection("Imported by", res.importedBy);
	addSection("Calls", res.calls);
	addSection("Called by", res.calledBy);
	addSection("Extends", res.extends);
	addSection("Extended by", res.extendedBy);
	return lines.join("\n");
}

module.exports = {
	GRAPH_VERSION,
	DEFAULT_OUT_DIR,
	CACHE_FILENAME,
	COMMIT_MAX_PCT,
	parseCommitPct,
	commitAllowed,
	findLabelFailures,
	parseTokenCost,
	buildChildEnv,
	sha256,
	collectSourceFiles,
	parseJsTs,
	parsePython,
	parseSourceFile,
	assembleGraph,
	renderGraphReport,
	loadCache,
	buildGraph,
	updateGraph,
	loadGraph,
	buildAdjacency,
	queryGraph,
	resolveNode,
	shortestPath,
	explainConcept,
	formatQuery,
	formatPath,
	formatExplain,
};
