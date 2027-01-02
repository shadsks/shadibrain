const {
	DEFAULT_BUDGET_CHARS,
	SOURCE_ORDER,
	MAX_DUPLICATE_REFS,
	MAX_OMISSION_ITEMS,
	MAX_EXPAND_POINTERS,
	canonicalContent,
	sha256Hex,
	publicPath,
	redactText,
} = require("./scope.js");

function parseSuppliedHashes(rawText) {
	const parsed = JSON.parse(String(rawText || "{}").replace(/^\uFEFF/, ""));
	const hashSet = new Set();
	const byId = new Map();
	if (Array.isArray(parsed)) {
		for (const h of parsed) if (typeof h === "string" && h.trim()) hashSet.add(h.trim());
		return { hashSet, byId };
	}
	if (parsed && typeof parsed === "object") {
		const mapSrc =
			parsed.recovery?.item_hashes && typeof parsed.recovery.item_hashes === "object"
				? parsed.recovery.item_hashes
				: parsed;
		for (const [k, v] of Object.entries(mapSrc)) {
			if (typeof v === "string" && v.trim()) {
				byId.set(k, v.trim());
				hashSet.add(v.trim());
			}
		}
		if (Array.isArray(parsed.items)) {
			for (const item of parsed.items) {
				if (item?.id && item?.content_hash) {
					byId.set(String(item.id), String(item.content_hash));
					hashSet.add(String(item.content_hash));
				}
			}
		}
	}
	return { hashSet, byId };
}

function compareCandidates(a, b) {
	if (b.score !== a.score) return b.score - a.score;
	if (b.updated_at !== a.updated_at) return b.updated_at - a.updated_at;
	const pa = SOURCE_ORDER[a.source] || 99;
	const pb = SOURCE_ORDER[b.source] || 99;
	return pa !== pb ? pa - pb : a.id.localeCompare(b.id);
}

function collectDbOverrides(opts, dbs) {
	const overrides = {};
	if (opts.memoryDb) overrides.memory_db = publicPath(dbs.memoryDb);
	if (opts.episodicDb) overrides.episodic_db = publicPath(dbs.episodicDb);
	if (opts.symbolsDb) overrides.symbols_db = publicPath(dbs.symbolsDb);
	if (opts.unifiedDb || dbs.unifiedFromEnv) overrides.unified_db = publicPath(dbs.unifiedDb);
	return overrides;
}

function buildRecoveryContext(opts, ctx) {
	const dbs = ctx.dbs;
	const sources = [...opts.sources].sort();
	const vaultEnabled = Boolean(opts.includeVault && opts.sources.has("vault"));
	const dbOverrides = collectDbOverrides(opts, dbs);
	const scope = {
		project: redactText(opts.project, ctx.security),
		project_root: ctx.projectRootCanon ? publicPath(ctx.projectRootCanon.real) : null,
		runtime_dir: publicPath(dbs.runtimeDir),
		db_overrides: dbOverrides,
		sources,
		include_vault: vaultEnabled,
		vault_dir: vaultEnabled && ctx.vaultDir ? publicPath(ctx.vaultDir) : null,
		vault_scopes: vaultEnabled ? opts.vaultScopes.map((s) => redactText(s, ctx.security)) : [],
		constraints: [...ctx.constraints],
	};
	const baseArgs = ["retrieve", "--project", scope.project];
	if (scope.project_root) baseArgs.push("--project-root", scope.project_root);
	baseArgs.push("--runtime-dir", scope.runtime_dir);
	for (const [k, flag] of [
		["memory_db", "--memory-db"],
		["episodic_db", "--episodic-db"],
		["symbols_db", "--symbols-db"],
		["unified_db", "--unified-db"],
	]) {
		if (dbOverrides[k]) baseArgs.push(flag, dbOverrides[k]);
	}
	baseArgs.push("--sources", sources.join(","));
	if (vaultEnabled) {
		baseArgs.push("--include-vault");
		if (scope.vault_dir) baseArgs.push("--vault-dir", scope.vault_dir);
		for (const s of scope.vault_scopes) baseArgs.push("--vault-scope", s);
	}
	for (const c of scope.constraints) baseArgs.push("--constraint", c);
	return { scope, baseArgs };
}

function buildExpandPointer(item, reason) {
	const expandArgs = ["--expand", item.id];
	if (item.chars > DEFAULT_BUDGET_CHARS) {
		expandArgs.push("--budget-chars", String(item.chars));
	}
	return {
		id: item.id,
		source: item.source,
		locator: item.ref.locator,
		content_hash: item.content_hash,
		reason,
		expand_args: expandArgs,
	};
}

function omitItem(ctx, item, reason) {
	ctx.omissions.push({
		id: item.id,
		source: item.source,
		reason,
		locator: item.ref.locator,
		content_hash: item.content_hash,
		chars: item.chars,
	});
}

function publicRef({ id, ref }) {
	const safe = { ...ref };
	if (safe.db) safe.db = publicPath(safe.db);
	if (id.startsWith("opaque:")) {
		safe.locator = id;
		if (safe.path) safe.path = id;
	}
	return safe;
}

function deduplicateCandidates(candidates, ctx) {
	const normalized = candidates
		.map((c) => {
			const content = canonicalContent(c.content);
			return {
				...c,
				ref: publicRef(c),
				content,
				content_hash: sha256Hex(content),
				chars: content.length,
				duplicate_refs: [],
				duplicate_refs_truncated: 0,
			};
		})
		.filter((c) => c.content.trim().length > 0)
		.sort(compareCandidates);

	const unique = [];
	const seenByHash = new Map();
	for (const item of normalized) {
		const existing = seenByHash.get(item.content_hash);
		if (existing) {
			if (existing.duplicate_refs.length < MAX_DUPLICATE_REFS) {
				existing.duplicate_refs.push(item.ref);
			} else {
				existing.duplicate_refs_truncated += 1;
			}
			omitItem(ctx, item, "duplicate");
		} else {
			seenByHash.set(item.content_hash, item);
			unique.push(item);
		}
	}
	return unique;
}

function selectBudgetedItems(unique, opts, ctx) {
	const included = [];
	const expandPointers = [];
	let expandPointersTruncated = 0;
	const itemHashes = Object.create(null);
	let usedChars = 0;

	const recordPointer = (item, reason) => {
		if (expandPointers.length < MAX_EXPAND_POINTERS) {
			expandPointers.push(buildExpandPointer(item, reason));
		} else {
			expandPointersTruncated += 1;
		}
	};

	for (const item of unique) {
		const unchanged =
			opts.changedOnly &&
			ctx.hashes &&
			(ctx.hashes.byId.get(item.id) === item.content_hash ||
				(!ctx.hashes.byId.size && ctx.hashes.hashSet.has(item.content_hash)));
		if (unchanged) {
			opts.onUnchanged?.(item.id);
			omitItem(ctx, item, "unchanged");
			continue;
		}
		if (included.length >= opts.maxItems) {
			omitItem(ctx, item, "max_items");
			recordPointer(item, "max_items");
			continue;
		}
		if (usedChars + item.chars > opts.budgetChars) {
			omitItem(ctx, item, "budget");
			recordPointer(item, "budget");
			continue;
		}
		included.push(item);
		itemHashes[item.id] = item.content_hash;
		usedChars += item.chars;
	}
	return { included, usedChars, itemHashes, expandPointers, expandPointersTruncated };
}

function countOmissions(omissions) {
	const counts = { duplicate: 0, budget: 0, max_items: 0, unchanged: 0, secret_file: 0 };
	for (const o of omissions) if (counts[o.reason] != null) counts[o.reason] += 1;
	return counts;
}

function buildBudgetSummary(opts, sel, ctx) {
	return {
		applies_to: "included_item_content",
		max_chars: opts.budgetChars,
		used_chars: sel.usedChars,
		max_items: opts.maxItems,
		included_items: sel.included.length,
		constraints_chars: ctx.constraints.reduce((n, s) => n + s.length, 0),
		metadata_limits: {
			max_duplicate_refs: MAX_DUPLICATE_REFS,
			max_omission_items: MAX_OMISSION_ITEMS,
			max_expand_pointers: MAX_EXPAND_POINTERS,
		},
	};
}

function assembleRetrieveResult(candidates, opts, ctx) {
	const unique = deduplicateCandidates(candidates, ctx);
	const sel = selectBudgetedItems(unique, opts, ctx);
	const recovery = buildRecoveryContext(opts, ctx);
	const boundedOmissions = ctx.omissions.slice(0, MAX_OMISSION_ITEMS);
	return {
		schema_version: 1,
		mode: "retrieve",
		read_only: true,
		project: recovery.scope.project,
		query: redactText(opts.query, ctx.security),
		budget: buildBudgetSummary(opts, sel, ctx),
		constraints: ctx.constraints,
		items: sel.included,
		omissions: {
			total: ctx.omissions.length,
			truncated: Math.max(0, ctx.omissions.length - boundedOmissions.length),
			counts: countOmissions(ctx.omissions),
			items: boundedOmissions,
		},
		recovery: {
			scope: recovery.scope,
			base_args: recovery.baseArgs,
			item_hashes: sel.itemHashes,
			expand_pointers: sel.expandPointers,
			expand_pointers_truncated: sel.expandPointersTruncated,
		},
		security: {
			redactions: ctx.security.redactions,
			secret_files_skipped: ctx.security.secret_files_skipped,
			project_isolation: "strict",
		},
		diagnostics: ctx.diagnostics,
	};
}

function formatTextReport(result) {
	if (result.mode === "check-schemas") {
		const lines = [
			`MODE: check-schemas (read_only=true, migration_needed=${result.migration_needed})`,
			`RUNTIME: ${result.runtime_dir}`,
			...result.databases.map((d) => `- ${d.source} [${d.status}] ${d.path} (${d.message}) tables=${JSON.stringify(d.tables)}`),
		];
		return `${lines.join("\n")}\n`;
	}
	const lines = [
		`PROJECT: ${result.project} | QUERY: ${result.query || "(all)"} | READ_ONLY: true`,
		`BUDGET (${result.budget.applies_to}): ${result.budget.used_chars}/${result.budget.max_chars} chars, ${result.budget.included_items}/${result.budget.max_items} items`,
		"CONSTRAINTS:",
		...(result.constraints.length ? result.constraints.map((c) => `- ${c}`) : ["- (none)"]),
		"ITEMS:",
	];
	if (!result.items.length) lines.push("- (none)");
	for (const item of result.items) {
		lines.push(`- [${item.source}] ${item.title} (${item.ref.locator}) hash=${item.content_hash.slice(0, 12)}`);
		lines.push(`  ${item.content.replace(/\n/g, "\n  ")}`);
	}
	const c = result.omissions.counts;
	lines.push(`OMISSIONS: total=${result.omissions.total} truncated=${result.omissions.truncated} duplicate=${c.duplicate} budget=${c.budget} max_items=${c.max_items} unchanged=${c.unchanged} secret_file=${c.secret_file}`);
	lines.push(`RECOVERY_SCOPE: ${JSON.stringify(result.recovery.scope)}`);
	for (const p of result.recovery.expand_pointers) {
		lines.push(`  recover [${p.reason}]: expand_args=${JSON.stringify(p.expand_args)} locator=${p.locator}`);
	}
	lines.push("DIAGNOSTICS:");
	for (const d of result.diagnostics) lines.push(`- ${d.source} [${d.status}/${d.code}] ${d.message}`);
	return `${lines.join("\n")}\n`;
}

module.exports = {
	parseSuppliedHashes,
	assembleRetrieveResult,
	formatTextReport,
};
