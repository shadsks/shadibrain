const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
	MAX_VAULT_FILES,
	MAX_VAULT_FILE_BYTES,
	SQL_SCAN_LIMIT,
	SECRET_FILENAME_RE,
	redactText,
	sha256Hex,
	normPath,
	publicPath,
	escapeLike,
	escapeFtsPhrase,
	buildFtsOrExpr,
	scoreText,
	matchesProjectPath,
	isSafeRelativePathUnderRoot,
	matchesMemoryRowScope,
	matchesLedgerRowScope,
	isSensitiveMemoryKey,
} = require("./scope.js");

function loadSqlite() {
	try {
		return require("node:sqlite").DatabaseSync;
	} catch (err) {
		return { error: err.message || "node:sqlite unavailable" };
	}
}

function resolveDefaultRuntimeDir(baseDir) {
	const envDir = (
		process.env.SUPERBRAIN_CONTEXT_RUNTIME_DIR ||
		process.env.SHADIBRAIN_RUNTIME_DIR ||
		""
	).trim();
	if (envDir) return path.resolve(envDir);

	const sibling = path.resolve(baseDir, "..", "runtime");
	if (fs.existsSync(sibling)) return sibling;

	const claude = (process.env.CLAUDE_CONFIG_DIR || "").trim()
		? path.resolve(process.env.CLAUDE_CONFIG_DIR)
		: path.join(os.homedir(), ".claude");
	const candidates = [
		process.env.SHADIBRAIN_HOME
			? path.join(path.resolve(process.env.SHADIBRAIN_HOME), "runtime")
			: "",
		path.join(claude, "superbrain", "runtime"),
		path.join(claude, "shadibrain", "runtime"),
	].filter(Boolean);
	return candidates.find((dir) => fs.existsSync(dir)) || candidates[0] || sibling;
}

function resolveDbPaths(opts, baseDir) {
	const runtimeDir = opts.runtimeDir
		? path.resolve(opts.runtimeDir)
		: resolveDefaultRuntimeDir(baseDir);
	const envDb = (process.env.SHADIBRAIN_DB_PATH || process.env.SB_DB_PATH || "").trim();
	const unifiedFromEnv = Boolean(!opts.unifiedDb && !opts.runtimeDir && envDb);
	const unifiedDb = opts.unifiedDb
		? path.resolve(opts.unifiedDb)
		: unifiedFromEnv
			? path.resolve(envDb)
			: path.join(runtimeDir, "shadibrain.db");

	return {
		runtimeDir,
		unifiedFromEnv,
		memoryDb: opts.memoryDb ? path.resolve(opts.memoryDb) : path.join(runtimeDir, "memory.sqlite"),
		episodicDb: opts.episodicDb ? path.resolve(opts.episodicDb) : path.join(runtimeDir, "episodic.sqlite"),
		symbolsDb: opts.symbolsDb ? path.resolve(opts.symbolsDb) : path.join(runtimeDir, "symbols.sqlite"),
		unifiedDb,
	};
}

function diag(source, status, filePath, code, message, scanned = 0, matched = 0) {
	return { source, status, path: publicPath(filePath), code, message: redactText(message), scanned, matched };
}

function openReadOnlyDb(DatabaseSync, dbPath, source, diagnostics) {
	if (DatabaseSync?.error) {
		diagnostics.push(diag(source, "skipped", dbPath, "SQLITE_UNAVAILABLE", DatabaseSync.error));
		return null;
	}
	if (!fs.existsSync(dbPath)) {
		diagnostics.push(diag(source, "skipped", dbPath, "NOT_FOUND", "database file not found"));
		return null;
	}
	try {
		return new DatabaseSync(dbPath, { readOnly: true });
	} catch (err) {
		diagnostics.push(diag(source, "error", dbPath, "OPEN_ERROR", err.message || "open failed"));
		return null;
	}
}

function getTableSet(db) {
	const rows = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all();
	return new Set(rows.map((r) => String(r.name)));
}

function buildPathFilter(ctx, columnExpr) {
	if (ctx.projectRootCanon) {
		// SQL only narrows the scan. The canonical path check enforces case and containment.
		const rootNorm = ctx.projectRootCanon.norm.toLowerCase();
		const prefix = rootNorm.endsWith("/") ? rootNorm : `${rootNorm}/`;
		const rawBase = path.basename(ctx.projectRootRaw || rootNorm).toLowerCase();
		const realBase = path.basename(rootNorm).toLowerCase();
		const args = [rootNorm, `${escapeLike(prefix)}%`, `%/${escapeLike(realBase)}/%`];
		const clauses = [
			`LOWER(REPLACE(${columnExpr}, '\\', '/')) = ?`,
			`LOWER(REPLACE(${columnExpr}, '\\', '/')) LIKE ? ESCAPE '!'`,
			`LOWER(REPLACE(${columnExpr}, '\\', '/')) LIKE ? ESCAPE '!'`,
		];
		if (rawBase && rawBase !== realBase) {
			clauses.push(`LOWER(REPLACE(${columnExpr}, '\\', '/')) LIKE ? ESCAPE '!'`);
			args.push(`%/${escapeLike(rawBase)}/%`);
		}
		return { clause: `(${clauses.join(" OR ")})`, args };
	}
	const pEsc = escapeLike(ctx.project.toLowerCase());
	return {
		clause: `(LOWER(REPLACE(${columnExpr}, '\\', '/')) LIKE ? ESCAPE '!' OR LOWER(REPLACE(${columnExpr}, '\\', '/')) LIKE ? ESCAPE '!')`,
		args: [`%/${pEsc}/%`, `%/${pEsc}.md`],
	};
}

function mapLegacyMemoryRows(rows, dbPath, usedFts, ctx) {
	const items = [];
	for (const r of rows) {
		if (!matchesProjectPath(r.path, ctx.project, ctx.projectRootCanon)) continue;
		const locator = normPath(r.path);
		const id = recoveryId("legacy-memory:" + locator, ctx);
		if (ctx.expandIds.size && !ctx.expandIds.has(id)) continue;
		const rowSec = { redactions: 0 };
		const title = redactText(r.title, rowSec);
		const content = redactText(r.snippet, rowSec);
		const textScore = scoreText(`${title} ${content}`, ctx.tokens);
		const score = textScore + (usedFts ? 10 : 0) + (r.source === "vault-superbrain" ? 5 : 0);
		if (ctx.tokens.length && !ctx.expandIds.size && (score === 0 || (rowSec.redactions > 0 && textScore === 0))) continue;
		ctx.security.redactions += rowSec.redactions;
		items.push({
			id,
			source: "legacy-memory",
			title,
			content,
			score,
			updated_at: Number(r.mtime) || 0,
			ref: { source: "legacy-memory", db: normPath(dbPath), table: "docs", locator },
		});
	}
	return items;
}

function queryLegacyMemory(DatabaseSync, dbPath, ctx) {
	const db = openReadOnlyDb(DatabaseSync, dbPath, "legacy-memory", ctx.diagnostics);
	if (!db) return [];
	try {
		const tables = getTableSet(db);
		if (!tables.has("docs")) {
			ctx.diagnostics.push(diag("legacy-memory", "skipped", dbPath, "SCHEMA_MISSING", "table docs not found"));
			return [];
		}
		const filter = buildPathFilter(ctx, "d.path");
		const usedFts = Boolean(ctx.tokens.length && tables.has("docs_fts") && !ctx.expandIds.size);
		const rows = usedFts
			? db
					.prepare(
						`SELECT d.path, d.source, d.title, d.mtime, d.snippet
						 FROM docs_fts JOIN docs d ON d.path = docs_fts.path
						 WHERE docs_fts MATCH ? AND ${filter.clause}
						 ORDER BY bm25(docs_fts) ASC, d.mtime DESC, d.path ASC LIMIT ?`,
					)
					.all(buildFtsOrExpr(ctx.tokens), ...filter.args, SQL_SCAN_LIMIT)
			: db
					.prepare(
						`SELECT d.path, d.source, d.title, d.mtime, d.snippet
						 FROM docs d WHERE ${filter.clause}
						 ORDER BY d.mtime DESC, d.path ASC LIMIT ?`,
					)
					.all(...filter.args, SQL_SCAN_LIMIT);
		const items = mapLegacyMemoryRows(rows, dbPath, usedFts, ctx);
		ctx.diagnostics.push(
			diag("legacy-memory", "ok", dbPath, "OK", `scanned ${rows.length}, matched ${items.length}`, rows.length, items.length),
		);
		return items;
	} catch (err) {
		ctx.diagnostics.push(diag("legacy-memory", "error", dbPath, "QUERY_ERROR", redactText(err.message, ctx.security)));
		return [];
	} finally {
		db.close();
	}
}

function parseEpisodeFiles(raw) {
	const text = String(raw || "").trim();
	if (!text) return [];
	if (text.startsWith("[")) {
		try {
			const parsed = JSON.parse(text);
			if (!Array.isArray(parsed)) return [];
			const out = [];
			for (const entry of parsed) {
				if (typeof entry !== "string" || !entry.trim()) return [];
				out.push(entry.trim());
			}
			return out;
		} catch {
			return [];
		}
	}
	return text.split(/[\r\n,]+/).map((s) => s.trim()).filter(Boolean);
}

function episodeStrictlyMatches(files, ctx) {
	return files.length > 0 && files.every((f) => matchesProjectPath(f, ctx.project, ctx.projectRootCanon));
}

function mapEpisodeRows(rows, dbPath, ctx) {
	const items = [];
	for (const r of rows) {
		const files = parseEpisodeFiles(r.files);
		if (!episodeStrictlyMatches(files, ctx)) continue;
		const id = recoveryId("legacy-episodic:episode:" + r.id, ctx);
		if (ctx.expandIds.size && !ctx.expandIds.has(id)) continue;
		const rowSec = { redactions: 0 };
		const title = redactText(r.problem, rowSec);
		const content = redactText(`Problem: ${r.problem}\nSolution: ${r.solution}`, rowSec);
		const score = scoreText(`${title} ${content} ${files.map(publicPath).join(" ")}`, ctx.tokens);
		if (ctx.tokens.length && !ctx.expandIds.size && score === 0) continue;
		ctx.security.redactions += rowSec.redactions;
		items.push({
			id,
			source: "legacy-episodic",
			title,
			content,
			score: score + 10,
			updated_at: Number(r.ts) || 0,
			ref: { source: "legacy-episodic", db: normPath(dbPath), table: "episodes", locator: `episodes#${r.id}` },
		});
	}
	return items;
}

function queryLegacyEpisodic(DatabaseSync, dbPath, ctx) {
	const db = openReadOnlyDb(DatabaseSync, dbPath, "legacy-episodic", ctx.diagnostics);
	if (!db) return [];
	try {
		if (!getTableSet(db).has("episodes")) {
			ctx.diagnostics.push(diag("legacy-episodic", "skipped", dbPath, "SCHEMA_MISSING", "table episodes not found"));
			return [];
		}
		const needles = ctx.projectRootCanon
			? [...new Set([path.basename(ctx.projectRootCanon.norm), path.basename(ctx.projectRootRaw || "")].map((s) => s.toLowerCase()).filter(Boolean))]
			: [ctx.project.toLowerCase()];
		const where = needles.map(() => "LOWER(files) LIKE ? ESCAPE '!'").join(" OR ");
		const rows = db
			.prepare(`SELECT id, ts, problem, files, solution FROM episodes WHERE ${where} ORDER BY ts DESC, id ASC LIMIT ?`)
			.all(...needles.map((n) => `%${escapeLike(n)}%`), SQL_SCAN_LIMIT);
		const items = mapEpisodeRows(rows, dbPath, ctx);
		ctx.diagnostics.push(
			diag("legacy-episodic", "ok", dbPath, "OK", `scanned ${rows.length}, matched ${items.length}`, rows.length, items.length),
		);
		return items;
	} catch (err) {
		ctx.diagnostics.push(diag("legacy-episodic", "error", dbPath, "QUERY_ERROR", redactText(err.message, ctx.security)));
		return [];
	} finally {
		db.close();
	}
}

function mapLegacySymbolRows(rows, dbPath, ctx) {
	const projLower = ctx.project.toLowerCase();
	const items = [];
	for (const r of rows) {
		if (String(r.repo || "").toLowerCase() !== projLower) continue;
		if (!isSafeRelativePathUnderRoot(r.relpath, ctx.projectRootCanon)) continue;
		const rel = normPath(r.relpath);
		const locator = `${r.repo}/${rel}:${Number(r.line) || 0}`;
		const id = recoveryId(`legacy-symbols:${locator}:${r.name}`, ctx);
		if (ctx.expandIds.size && !ctx.expandIds.has(id)) continue;
		const rowSec = { redactions: 0 };
		const title = redactText(`${r.kind} ${r.name}`, rowSec);
		const content = redactText(`${locator} | ${r.sig}`, rowSec);
		const score = scoreText(`${title} ${content}`, ctx.tokens);
		if (ctx.tokens.length && !ctx.expandIds.size && score === 0) continue;
		ctx.security.redactions += rowSec.redactions;
		items.push({
			id,
			source: "legacy-symbols",
			title,
			content,
			score,
			updated_at: 0,
			ref: { source: "legacy-symbols", db: normPath(dbPath), table: "symbols", locator },
		});
	}
	return items;
}

function queryLegacySymbols(DatabaseSync, dbPath, ctx) {
	const db = openReadOnlyDb(DatabaseSync, dbPath, "legacy-symbols", ctx.diagnostics);
	if (!db) return [];
	try {
		if (!getTableSet(db).has("symbols")) {
			ctx.diagnostics.push(diag("legacy-symbols", "skipped", dbPath, "SCHEMA_MISSING", "table symbols not found"));
			return [];
		}
		const repoExpr = `repo:${escapeFtsPhrase(ctx.project)}`;
		const ftsExpr = ctx.tokens.length && !ctx.expandIds.size ? `${repoExpr} AND (${buildFtsOrExpr(ctx.tokens)})` : repoExpr;
		const rows = db
			.prepare(
				`SELECT repo, relpath, line, kind, name, sig FROM symbols
				 WHERE symbols MATCH ?
				 ORDER BY bm25(symbols) ASC, relpath ASC, CAST(line AS INTEGER) ASC, name ASC LIMIT ?`,
			)
			.all(ftsExpr, SQL_SCAN_LIMIT);
		const items = mapLegacySymbolRows(rows, dbPath, ctx);
		ctx.diagnostics.push(
			diag("legacy-symbols", "ok", dbPath, "OK", `scanned ${rows.length}, matched ${items.length}`, rows.length, items.length),
		);
		return items;
	} catch (err) {
		ctx.diagnostics.push(diag("legacy-symbols", "error", dbPath, "QUERY_ERROR", redactText(err.message, ctx.security)));
		return [];
	} finally {
		db.close();
	}
}

// Derive the same handle on each scoped read, before filtering or recording metadata.
function recoveryId(raw, ctx, sensitive = false) {
	if (!sensitive && redactText(raw, ctx.security) === raw) return raw;
	return "opaque:" + sha256Hex(JSON.stringify([ctx.project, ctx.projectRootCanon?.norm, raw]));
}

function queryUnifiedMemory(db, dbPath, ctx) {
	const rows = db
		.prepare("SELECT key, value, tags, updated_at FROM memory ORDER BY updated_at DESC, key ASC LIMIT ?")
		.all(SQL_SCAN_LIMIT);
	const items = [];
	for (const r of rows) {
		if (!matchesMemoryRowScope(r, ctx.project, ctx.projectRootCanon)) continue;
		const secretField = isSensitiveMemoryKey(r.key);
		const id = recoveryId("unified-memory:" + r.key, ctx, secretField);
		if (ctx.expandIds.size && !ctx.expandIds.has(id)) continue;
		const opaque = id.startsWith("opaque:");
		const rowSec = { redactions: secretField ? 1 : 0 };
		const title = opaque ? "[REDACTED]" : r.key;
		const content = secretField ? "[REDACTED]" : redactText(r.value, rowSec);
		const score = scoreText(`${title} ${content} ${redactText(r.tags)}`, ctx.tokens);
		if (ctx.tokens.length && !ctx.expandIds.size && score === 0) continue;
		ctx.security.redactions += rowSec.redactions;
		items.push({
			id,
			source: "unified-memory",
			title,
			content,
			score: score + 15,
			updated_at: Number(r.updated_at) || 0,
			ref: { source: "unified-memory", db: normPath(dbPath), table: "memory", locator: opaque ? id : "memory:" + r.key },
		});
	}
	return { items, scanned: rows.length };
}

function queryUnifiedLedger(db, dbPath, ctx) {
	const rows = db
		.prepare("SELECT id, title, status, route, updated_at FROM ledger ORDER BY updated_at DESC, id ASC LIMIT ?")
		.all(SQL_SCAN_LIMIT);
	const items = [];
	for (const r of rows) {
		if (!matchesLedgerRowScope(r, ctx.project)) continue;
		const id = recoveryId("unified-ledger:" + r.id, ctx);
		if (ctx.expandIds.size && !ctx.expandIds.has(id)) continue;
		const rowSec = { redactions: 0 };
		const title = redactText(`${r.id} (${r.status})`, rowSec);
		const content = redactText(`[${r.status}] ${r.id}: ${r.title}`, rowSec);
		const score = scoreText(`${title} ${content} ${redactText(r.route)}`, ctx.tokens);
		if (ctx.tokens.length && !ctx.expandIds.size && score === 0) continue;
		ctx.security.redactions += rowSec.redactions;
		items.push({
			id,
			source: "unified-ledger",
			title,
			content,
			score: score + 20,
			updated_at: Number(r.updated_at) || 0,
			ref: { source: "unified-ledger", db: normPath(dbPath), table: "ledger", locator: `ledger:${r.id}` },
		});
	}
	return { items, scanned: rows.length };
}

function queryUnifiedSymbols(db, dbPath, ctx) {
	const filter = buildPathFilter(ctx, "path");
	const rows = db
		.prepare(
			`SELECT path, name, kind, line, mtime FROM symbols
			 WHERE ${filter.clause}
			 ORDER BY mtime DESC, path ASC, line ASC, name ASC LIMIT ?`,
		)
		.all(...filter.args, SQL_SCAN_LIMIT);
	const items = [];
	for (const r of rows) {
		if (!matchesProjectPath(r.path, ctx.project, ctx.projectRootCanon)) continue;
		const locator = `${normPath(r.path)}:${r.line}`;
		const id = recoveryId(`unified-symbols:${locator}:${r.name}`, ctx);
		if (ctx.expandIds.size && !ctx.expandIds.has(id)) continue;
		const rowSec = { redactions: 0 };
		const title = redactText(`${r.kind} ${r.name}`, rowSec);
		const content = redactText(`${locator} | ${r.kind} ${r.name}`, rowSec);
		const score = scoreText(`${title} ${content}`, ctx.tokens);
		if (ctx.tokens.length && !ctx.expandIds.size && score === 0) continue;
		ctx.security.redactions += rowSec.redactions;
		items.push({
			id,
			source: "unified-symbols",
			title,
			content,
			score,
			updated_at: Number(r.mtime) || 0,
			ref: { source: "unified-symbols", db: normPath(dbPath), table: "symbols", locator },
		});
	}
	return { items, scanned: rows.length };
}

function queryUnifiedDb(DatabaseSync, dbPath, ctx) {
	const db = openReadOnlyDb(DatabaseSync, dbPath, "unified", ctx.diagnostics);
	if (!db) return [];
	try {
		const tables = getTableSet(db);
		if (!tables.has("memory") && !tables.has("ledger") && !tables.has("symbols")) {
			ctx.diagnostics.push(diag("unified", "skipped", dbPath, "SCHEMA_MISSING", "no memory/ledger/symbols tables"));
			return [];
		}
		const items = [];
		let scanned = 0;
		for (const [tbl, fn] of [
			["memory", queryUnifiedMemory],
			["ledger", queryUnifiedLedger],
			["symbols", queryUnifiedSymbols],
		]) {
			if (!tables.has(tbl)) continue;
			const res = fn(db, dbPath, ctx);
			items.push(...res.items);
			scanned += res.scanned;
		}
		ctx.diagnostics.push(diag("unified", "ok", dbPath, "OK", `scanned ${scanned}, matched ${items.length}`, scanned, items.length));
		return items;
	} catch (err) {
		ctx.diagnostics.push(diag("unified", "error", dbPath, "QUERY_ERROR", redactText(err.message, ctx.security)));
		return [];
	} finally {
		db.close();
	}
}

function validateVaultScope(vaultReal, relScope) {
	if (!relScope || relScope.includes("\0") || path.isAbsolute(relScope) || /^[A-Za-z]:/.test(relScope)) {
		throw new Error(`invalid --vault-scope: ${relScope}`);
	}
	if (relScope.replace(/\\/g, "/").split("/").some((p) => p === ".." || p === "")) {
		throw new Error(`path traversal rejected in --vault-scope: ${relScope}`);
	}
	const target = path.resolve(vaultReal, relScope);
	const rel = path.relative(vaultReal, target);
	if (rel.startsWith("..") || path.isAbsolute(rel)) {
		throw new Error(`--vault-scope escapes vault root: ${relScope}`);
	}
	return target;
}

function pushVaultFileIfSafe(filePath, base, st, state) {
	if (SECRET_FILENAME_RE.test(base)) {
		state.secretSkipped.push(normPath(filePath));
		return;
	}
	if (path.extname(base).toLowerCase() === ".md" && st.size <= MAX_VAULT_FILE_BYTES) {
		state.files.push({ filePath, mtimeMs: st.mtimeMs });
	}
}

function collectScopedVaultFiles(targetPath, vaultReal, state) {
	if (state.files.length >= MAX_VAULT_FILES || !fs.existsSync(targetPath)) return;
	const lstat = fs.lstatSync(targetPath);
	if (lstat.isSymbolicLink()) return;
	const real = fs.realpathSync(targetPath);
	const rel = path.relative(vaultReal, real);
	if (rel.startsWith("..") || path.isAbsolute(rel)) return;
	if (lstat.isFile()) {
		pushVaultFileIfSafe(real, path.basename(real), lstat, state);
		return;
	}
	if (!lstat.isDirectory()) return;
	const entries = fs.readdirSync(real, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
	for (const entry of entries) {
		if (state.files.length >= MAX_VAULT_FILES || entry.isSymbolicLink()) continue;
		const full = path.join(real, entry.name);
		if (entry.isDirectory() && !entry.name.startsWith(".")) {
			collectScopedVaultFiles(full, vaultReal, state);
		} else if (entry.isFile()) {
			const st = fs.lstatSync(full);
			if (!st.isSymbolicLink()) pushVaultFileIfSafe(full, entry.name, st, state);
		}
	}
}

function mapVaultFiles(files, vaultScopes, ctx) {
	const items = [];
	for (const f of files) {
		if (!vaultScopes.length && !matchesProjectPath(f.filePath, ctx.project, "")) continue;
		const locator = normPath(f.filePath);
		const id = recoveryId("vault:" + locator, ctx);
		if (ctx.expandIds.size && !ctx.expandIds.has(id)) continue;
		const raw = fs.readFileSync(f.filePath, "utf8");
		const rowSec = { redactions: 0 };
		const title = redactText(path.basename(f.filePath, ".md"), rowSec);
		const content = redactText(raw, rowSec);
		const score = scoreText(`${title} ${content}`, ctx.tokens);
		if (ctx.tokens.length && !ctx.expandIds.size && score === 0) continue;
		ctx.security.redactions += rowSec.redactions;
		items.push({
			id,
			source: "vault",
			title,
			content,
			score,
			updated_at: Math.floor(f.mtimeMs / 1000),
			ref: { source: "vault", path: locator, locator },
		});
	}
	return items;
}

function queryOptInVault(vaultDir, vaultScopes, ctx) {
	if (!vaultDir || !fs.existsSync(vaultDir)) {
		ctx.diagnostics.push(diag("vault", "skipped", vaultDir || "(unset)", "NOT_FOUND", "opt-in vault dir not found"));
		return [];
	}
	const vaultReal = fs.realpathSync(vaultDir);
	const targets = vaultScopes.length
		? vaultScopes.map((s) => validateVaultScope(vaultReal, s))
		: [
				path.join(vaultReal, "Notes", "Superbrain", "Ledger", `${ctx.project}.md`),
				path.join(vaultReal, "References", "sessions", ctx.project),
				path.join(vaultReal, "References", "claude-mem", ctx.project),
			];
	const state = { files: [], secretSkipped: [] };
	for (const t of targets) collectScopedVaultFiles(t, vaultReal, state);
	for (const skipped of state.secretSkipped) {
		ctx.security.secret_files_skipped += 1;
		const id = recoveryId("vault:" + skipped, ctx, true);
		ctx.omissions.push({ id, source: "vault", reason: "secret_file", locator: id, content_hash: "", chars: 0 });
	}
	const items = mapVaultFiles(state.files, vaultScopes, ctx);
	ctx.diagnostics.push(
		diag("vault", "ok", vaultReal, "OK", `scanned ${state.files.length}, matched ${items.length}`, state.files.length, items.length),
	);
	return items;
}

function inspectSingleDbSchema(DatabaseSync, spec) {
	const base = { source: spec.source, path: publicPath(spec.path), expected_tables: spec.expected };
	if (DatabaseSync?.error) {
		return { ...base, exists: fs.existsSync(spec.path), status: "skipped", tables: {}, missing_tables: spec.expected, message: DatabaseSync.error };
	}
	if (!fs.existsSync(spec.path)) {
		return { ...base, exists: false, status: "skipped", tables: {}, missing_tables: spec.expected, message: "database file not found" };
	}
	let db;
	try {
		db = new DatabaseSync(spec.path, { readOnly: true });
		const present = getTableSet(db);
		const tables = {};
		const missing = [];
		for (const tbl of spec.expected) {
			if (!present.has(tbl)) missing.push(tbl);
			else tables[tbl] = Number(db.prepare(`SELECT COUNT(*) AS n FROM "${tbl.replace(/"/g, '""')}"`).get().n) || 0;
		}
		return {
			...base,
			exists: true,
			status: missing.length === 0 ? "ok" : "skipped",
			tables,
			missing_tables: missing,
			message: missing.length === 0 ? "schema compatible (read-only)" : `missing tables: ${missing.join(", ")}`,
		};
	} catch (err) {
		return { ...base, exists: true, status: "error", tables: {}, missing_tables: spec.expected, message: "schema inspection failed" };
	} finally {
		if (db) db.close();
	}
}

function runCheckSchemas(opts, baseDir) {
	const DatabaseSync = loadSqlite();
	const dbs = resolveDbPaths(opts, baseDir);
	const specs = [
		{ source: "legacy-memory", path: dbs.memoryDb, expected: ["docs", "docs_fts"] },
		{ source: "legacy-episodic", path: dbs.episodicDb, expected: ["episodes"] },
		{ source: "legacy-symbols", path: dbs.symbolsDb, expected: ["file_meta", "symbols"] },
		{ source: "unified", path: dbs.unifiedDb, expected: ["ledger", "memory", "read_hashes", "symbols", "telemetry"] },
	];
	return {
		schema_version: 1,
		mode: "check-schemas",
		read_only: true,
		migration_needed: false,
		runtime_dir: publicPath(dbs.runtimeDir),
		databases: specs.map((s) => inspectSingleDbSchema(DatabaseSync, s)),
	};
}

module.exports = {
	loadSqlite,
	resolveDbPaths,
	queryLegacyMemory,
	queryLegacyEpisodic,
	queryLegacySymbols,
	queryUnifiedDb,
	validateVaultScope,
	queryOptInVault,
	runCheckSchemas,
};
