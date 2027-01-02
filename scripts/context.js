#!/usr/bin/env node

// Local deterministic read-only context retrieval CLI.
// Portable zero-dependency implementation using installed Node built-ins only.
// Supports legacy SQLite (memory.sqlite, episodic.sqlite, symbols.sqlite),
// unified SQLite (shadibrain.db), and opt-in scoped vault notes.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
	DEFAULT_BUDGET_CHARS,
	DEFAULT_MAX_ITEMS,
	VALID_SOURCES,
	redactText,
	canonicalContent,
	tokenizeQuery,
	isSafeProjectName,
	canonicalizeRoot,
	matchesProjectPath,
} = require("./context-lib/scope.js");
const {
	loadSqlite,
	resolveDbPaths,
	queryLegacyMemory,
	queryLegacyEpisodic,
	queryLegacySymbols,
	queryUnifiedDb,
	validateVaultScope,
	queryOptInVault,
	runCheckSchemas,
} = require("./context-lib/sources.js");
const {
	parseSuppliedHashes,
	assembleRetrieveResult,
	formatTextReport,
} = require("./context-lib/assemble.js");

function usageText() {
	return [
		"Usage: node context.js [retrieve|check-schemas] [options]",
		"  --project <name>          Required project scope (or via --project-root)",
		"  --project-root <dir>      Canonical project root; enforces strict path containment",
		"  --query, -q <text>        Optional search terms (bound/sanitized)",
		"  --sources <csv>           Subset of memory,episodic,symbols,unified,vault",
		"  --include-vault           Opt-in to scoped Obsidian vault notes (OFF by default)",
		"  --vault-dir <dir>         Vault root path (used only with --include-vault)",
		"  --vault-scope <relpath>   Repeatable vault-relative subdir/file (no traversal)",
		"  --runtime-dir <dir>       Runtime dir for SQLite DBs (disables global fallback)",
		"  --memory-db/--episodic-db/--symbols-db/--unified-db <path>",
		"  --budget-chars <N>        Max chars for included item content only (default 4000; excludes envelope)",
		"  --max-items <N>           Max included items (default 25)",
		"  --constraint <text>       Repeatable constraint preserved verbatim outside budget",
		"  --constraints-file <path> Read-only file of constraints (JSON array or lines)",
		"  --hashes <file>           Prior hashes JSON file (or prior context.js JSON)",
		"  --hashes-json <json>      Inline prior hashes JSON",
		"  --snapshot --store DIR [--notes-stdin] [--prior ID --changed-only]",
		"  --recover ID --store DIR  Use same root, project and optional --provider, --task, --session",
		"  --retry-full              Capture fresh if the requested delta base is missing",
		"  --changed-only            Omit items matching supplied hashes",
		"  --expand <id>             Repeatable recovery pointer ID to fetch directly",
		"  --format <json|text>      Output format (default json)",
		"  --help, -h                Show help",
		"",
	].join("\n");
}

function parsePositiveInt(val, flag) {
	const n = Number(val);
	if (!Number.isInteger(n) || n <= 0) throw new Error(`${flag} must be a positive integer`);
	return n;
}

function createDefaultOpts() {
	return {
		mode: "retrieve",
		project: "",
		projectRoot: "",
		query: "",
		sources: new Set(["memory", "episodic", "symbols", "unified"]),
		includeVault: false,
		vaultDir: "",
		vaultScopes: [],
		runtimeDir: "",
		memoryDb: "",
		episodicDb: "",
		symbolsDb: "",
		unifiedDb: "",
		budgetChars: DEFAULT_BUDGET_CHARS,
		maxItems: DEFAULT_MAX_ITEMS,
		constraints: [],
		constraintsFile: "",
		hashesFile: "",
		hashesJson: "",
		changedOnly: false,
		expandIds: [],
		format: "json",
		help: false,
	};
}

function parseSourcesFlag(raw, opts) {
	const parts = raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
	if (!parts.length) throw new Error("--sources cannot be empty");
	opts.sources = new Set();
	for (const p of parts) {
		if (!VALID_SOURCES.has(p)) throw new Error(`unknown source: ${p}`);
		opts.sources.add(p);
		if (p === "vault") opts.includeVault = true;
	}
}

function applyFlag(flag, nextVal, opts) {
	if (flag === "--snapshot" || flag === "--notes-stdin") {
		opts[flag === "--snapshot" ? "snapshot" : "notesStdin"] = true;
		return;
	}
	const valueMap = {
		"--store": "store", "--recover": "recover", "--prior": "prior",
		"--provider": "provider", "--task": "task", "--session": "session",
		"--project": "project",
		"--project-root": "projectRoot",
		"--query": "query",
		"-q": "query",
		"--vault-dir": "vaultDir",
		"--runtime-dir": "runtimeDir",
		"--memory-db": "memoryDb",
		"--episodic-db": "episodicDb",
		"--symbols-db": "symbolsDb",
		"--unified-db": "unifiedDb",
		"--constraints-file": "constraintsFile",
		"--hashes": "hashesFile",
		"--hashes-json": "hashesJson",
	};
	if (valueMap[flag]) { opts[valueMap[flag]] = nextVal(flag); return; }
	if (flag === "--vault-scope") { opts.vaultScopes.push(nextVal(flag)); return; }
	if (flag === "--constraint" || flag === "--constraints") { opts.constraints.push(nextVal(flag)); return; }
	if (flag === "--expand") { opts.expandIds.push(nextVal(flag)); return; }
	if (flag === "--budget-chars") { opts.budgetChars = parsePositiveInt(nextVal(flag), flag); return; }
	if (flag === "--max-items") { opts.maxItems = parsePositiveInt(nextVal(flag), flag); return; }
	if (flag === "--include-vault") { opts.includeVault = true; opts.sources.add("vault"); return; }
	if (flag === "--retry-full") { opts.retryFull = true; return; }
	if (flag === "--changed-only") { opts.changedOnly = true; return; }
	if (flag === "--check-schemas") { opts.mode = "check-schemas"; return; }
	if (flag === "--help" || flag === "-h") { opts.help = true; return; }
	if (flag === "--sources") { parseSourcesFlag(nextVal(flag), opts); return; }
	if (flag === "--format") {
		const fmt = nextVal(flag).toLowerCase();
		if (fmt !== "json" && fmt !== "text") throw new Error(`--format must be json or text, got: ${fmt}`);
		opts.format = fmt;
		return;
	}
	throw new Error(`unknown argument: ${flag}`);
}

function parseArgs(argv) {
	const opts = createDefaultOpts();
	let i = 0;
	if (argv[0] === "retrieve" || argv[0] === "check-schemas") {
		opts.mode = argv[0];
		i = 1;
	}
	const nextVal = (flag) => {
		if (i + 1 >= argv.length) throw new Error(`missing value for ${flag}`);
		i += 1;
		return argv[i];
	};
	for (; i < argv.length; i += 1) applyFlag(argv[i], nextVal, opts);
	if (!opts.project && opts.projectRoot) opts.project = path.basename(path.resolve(opts.projectRoot));
	return opts;
}

function loadConstraints(opts, security) {
	const raw = [...opts.constraints];
	if (opts.constraintsFile) {
		const text = fs.readFileSync(path.resolve(opts.constraintsFile), "utf8");
		let loaded = false;
		if (text.trim().startsWith("[")) {
			try {
				const parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
				if (Array.isArray(parsed)) {
					for (const entry of parsed) raw.push(String(entry));
					loaded = true;
				}
			} catch {
				loaded = false;
			}
		}
		if (!loaded) for (const line of text.split(/\r?\n/)) raw.push(line);
	}
	const seen = new Set();
	const out = [];
	for (const c of raw) {
		const clean = canonicalContent(redactText(c, security)).trim();
		if (clean && !seen.has(clean)) {
			seen.add(clean);
			out.push(clean);
		}
	}
	return out;
}

function resolveVaultDir(opts) {
	if (opts.vaultDir) return path.resolve(opts.vaultDir);
	const envVault = (process.env.SHADIBRAIN_VAULT || "").trim();
	return envVault ? path.resolve(envVault) : "";
}

function buildRetrieveContext(opts, projectRootCanon) {
	const security = { redactions: 0, secret_files_skipped: 0 };
	const constraints = loadConstraints(opts, security);
	const hashes = opts.hashesFile
		? parseSuppliedHashes(fs.readFileSync(path.resolve(opts.hashesFile), "utf8"))
		: opts.hashesJson
			? parseSuppliedHashes(opts.hashesJson)
			: null;
	const vaultDir = resolveVaultDir(opts);
	if (opts.vaultScopes.length) {
		const rootCheck = opts.includeVault && vaultDir && fs.existsSync(vaultDir) ? fs.realpathSync(vaultDir) : os.tmpdir();
		for (const scope of opts.vaultScopes) validateVaultScope(rootCheck, scope);
	}
	return {
		project: opts.project,
		projectRootRaw: opts.projectRoot ? path.resolve(opts.projectRoot) : "",
		projectRootCanon,
		dbs: resolveDbPaths(opts, __dirname),
		vaultDir,
		tokens: tokenizeQuery(opts.query),
		expandIds: new Set(opts.expandIds),
		constraints,
		hashes,
		security,
		diagnostics: [],
		omissions: [],
	};
}

function runRetrieve(opts) {
	if (!isSafeProjectName(opts.project)) {
		throw new Error("--project is required and must be a safe identifier (A-Za-z0-9._-)");
	}
	const projectRootCanon = opts.projectRoot ? canonicalizeRoot(opts.projectRoot) : null;
	if (opts.projectRoot && !projectRootCanon) {
		throw new Error(`invalid --project-root: ${opts.projectRoot}`);
	}
	const ctx = buildRetrieveContext(opts, projectRootCanon);
	const DatabaseSync = loadSqlite();
	const candidates = [];
	if (opts.sources.has("memory")) candidates.push(...queryLegacyMemory(DatabaseSync, ctx.dbs.memoryDb, ctx));
	if (opts.sources.has("episodic")) candidates.push(...queryLegacyEpisodic(DatabaseSync, ctx.dbs.episodicDb, ctx));
	if (opts.sources.has("symbols")) candidates.push(...queryLegacySymbols(DatabaseSync, ctx.dbs.symbolsDb, ctx));
	if (opts.sources.has("unified")) candidates.push(...queryUnifiedDb(DatabaseSync, ctx.dbs.unifiedDb, ctx));
	if (opts.includeVault && opts.sources.has("vault")) {
		candidates.push(...queryOptInVault(ctx.vaultDir, opts.vaultScopes, ctx));
	}
	return assembleRetrieveResult(candidates, opts, ctx);
}

function main(argv) {
	let opts;
	try {
		opts = parseArgs(argv);
	} catch (err) {
		process.stderr.write(`error: ${redactText(err.message)}\n`);
		process.exitCode = 2;
		return;
	}
	if (opts.help) {
		process.stdout.write(usageText());
		return;
	}
	try {
		if (["snapshot", "store", "recover", "prior", "provider", "task", "session", "notesStdin", "retryFull"]
			.some(key => Object.hasOwn(opts, key))) {
			const result = require("./context-lib/snapshot").snapshot(opts, runRetrieve);
			process.stdout.write(JSON.stringify(result) + "\n");
			return;
		}
		const result = opts.mode === "check-schemas" ? runCheckSchemas(opts, __dirname) : runRetrieve(opts);
		const output = opts.format === "text" ? formatTextReport(result) : `${JSON.stringify(result, null, 2)}\n`;
		process.stdout.write(output);
	} catch (err) {
		process.stderr.write(`error: ${redactText(err.message)}\n`);
		process.exitCode = 2;
	}
}

if (require.main === module) main(process.argv.slice(2));

module.exports = {
	parseArgs,
	runCheckSchemas: (opts) => runCheckSchemas(opts, __dirname),
	runRetrieve,
	redactText,
	matchesProjectPath,
};
