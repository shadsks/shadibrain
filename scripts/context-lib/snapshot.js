const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { redactText, sha256Hex, isSafeProjectName } = require("./scope");

const LIMIT = 1024 * 1024;
const fields = ["requirements", "decisions", "rejected", "failures", "tests", "refs", "unfinished"];
const encode = JSON.stringify;
const digest = value => sha256Hex(encode(value));
const size = value => Buffer.byteLength(encode(value) + "\n");

function check(ok, message = "invalid snapshot input") {
	if (!ok) throw new Error(message);
}

function read(fd) {
	const bytes = Buffer.alloc(LIMIT + 1);
	let used = 0;
	while (used <= LIMIT) {
		const count = fs.readSync(fd, bytes, used, bytes.length - used, null);
		if (!count) break;
		used += count;
	}
	check(used <= LIMIT, "snapshot input exceeds 1 MiB");
	return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used));
}

function parse(raw) {
	try { return JSON.parse(raw); }
	catch { throw new Error("invalid snapshot JSON"); }
}

function clean(value) {
	return JSON.parse(encode(value, (_, v) => typeof v === "string" ? redactText(v) : v));
}

function scopeFor(o) {
	check(isSafeProjectName(o.project) && o.projectRoot && o.store, "snapshot requires project, root and store");
	const root = o.projectRoot.trim();
	check(fs.statSync(root).isDirectory() && fs.lstatSync(o.store).isDirectory());
	const scope = { project: o.project, root: sha256Hex(fs.realpathSync.native(root)) };
	for (const key of ["provider", "task", "session"]) {
		if (o[key] !== undefined) {
			check(isSafeProjectName(o[key]) && redactText(o[key]) === o[key]);
			scope[key] = o[key];
		}
	}
	check(redactText(o.project) === o.project);
	return scope;
}

function preference(p, scope) {
	const allowed = ["scope", "target", "key", "value", "provenance", "confidence", "timestamp", "invalidated"];
	check(p && Object.keys(p).every(k => allowed.includes(k)));
	check(["global", "project", "provider", "task", "session"].includes(p.scope));
	check(p.target && p.target === (p.scope === "global" ? "*" : scope[p.scope]));
	check(isSafeProjectName(p.key) && redactText(p.key) === p.key);
	check([p.value, p.provenance].every(v => typeof v === "string" && v.trim()));
	check(Number.isFinite(p.confidence) && p.confidence >= 0 && p.confidence <= 1);
	check(typeof p.timestamp === "string" && Number.isFinite(Date.parse(p.timestamp)) &&
		new Date(p.timestamp).toISOString() === p.timestamp);
	check(p.invalidated === undefined || typeof p.invalidated === "boolean");
	return [encode([p.scope, p.target, p.key]), clean(p)];
}

function mergeNotes(old, input, scope) {
	check(input && typeof input === "object" && !Array.isArray(input));
	check(Object.keys(input).every(k => fields.includes(k) || k === "preferences"));
	const notes = {};
	for (const k of fields) {
		const list = Object.hasOwn(input, k) ? input[k] : old?.[k] || [];
		check(Array.isArray(list) && list.every(v => typeof v === "string"));
		notes[k] = clean(list);
	}
	const prefs = new Map();
	check(!Object.hasOwn(input, "preferences") || Array.isArray(input.preferences));
	for (const p of [...(old?.preferences || []), ...(input.preferences || [])]) {
		const [key, record] = preference(p, scope);
		const prior = prefs.get(key);
		check(!prior || prior.timestamp < record.timestamp || encode(prior) === encode(record),
			"stale or conflicting preference");
		prefs.set(key, record);
	}
	return { ...notes, preferences: [...prefs.values()] };
}

const { VALID_SOURCES } = require("./scope");
const str = v => typeof v === "string";
const count = v => Number.isSafeInteger(v) && v >= 0;
const positive = v => Number.isInteger(v) && v > 0;
const list = valid => v => Array.isArray(v) && v.every(valid);
const strings = list(str);
const record = v => v !== null && typeof v === "object" && !Array.isArray(v);
const shape = spec => v => record(v) && Object.keys(v).length === Object.keys(spec).length &&
	Object.entries(spec).every(([key, valid]) => Object.hasOwn(v, key) && valid(v[key]));
const tables = {
	"legacy-memory": "docs", "legacy-episodic": "episodes", "legacy-symbols": "symbols",
	"unified-memory": "memory", "unified-ledger": "ledger", "unified-symbols": "symbols",
};
const source = v => str(v) && (v === "vault" || Object.hasOwn(tables, v));
const hash = v => str(v) && /^[a-f0-9a-f]{64}$/.test(v);
const reasons = { duplicate: count, budget: count, max_items: count, unchanged: count, secret_file: count };
const pointer = { id: str, source, locator: str, content_hash: hash };

function validRef(ref) {
	if (ref?.source === "vault") return shape({ source, path: str, locator: str })(ref);
	return shape({ source, db: str, table: str, locator: str })(ref) && tables[ref.source] === ref.table;
}

const validItem = shape({
	id: str, source, title: str, content: str, score: Number.isFinite, updated_at: Number.isFinite,
	ref: validRef, content_hash: hash, chars: count, duplicate_refs: list(validRef), duplicate_refs_truncated: count,
});

function validDiagnostic(d) {
	const codes = { ok: ["OK"], skipped: ["SQLITE_UNAVAILABLE", "NOT_FOUND", "SCHEMA_MISSING"],
		error: ["OPEN_ERROR", "QUERY_ERROR"] };
	return shape({ source: str, status: str, path: str, code: str, message: str, scanned: count, matched: count })(d) &&
		["legacy-memory", "legacy-episodic", "legacy-symbols", "unified", "vault"].includes(d.source) &&
		Object.hasOwn(codes, d.status) && codes[d.status].includes(d.code);
}

function validScope(s) {
	const overrides = v => record(v) && Object.entries(v).every(([k, value]) =>
		["memory_db", "episodic_db", "symbols_db", "unified_db"].includes(k) && str(value));
	const nullable = v => v === null || str(v);
	return shape({ project: str, project_root: nullable, runtime_dir: str, db_overrides: overrides,
		sources: list(v => VALID_SOURCES.has(v)), include_vault: v => typeof v === "boolean",
		vault_dir: nullable, vault_scopes: strings, constraints: strings })(s) &&
		s.sources.length > 0 && encode(s.sources) === encode([...new Set(s.sources)].sort());
}

function validateNested({ budget, omissions, recovery, security, diagnostics }) {
	check(shape({ applies_to: v => v === "included_item_content", max_chars: positive, used_chars: count,
		max_items: positive, included_items: count, constraints_chars: count,
		metadata_limits: shape({ max_duplicate_refs: positive, max_omission_items: positive,
			max_expand_pointers: positive }) })(budget));
	check(budget.used_chars <= budget.max_chars && budget.included_items <= budget.max_items);
	check(shape({ redactions: count, secret_files_skipped: count, project_isolation: v => v === "strict" })(security));
	check(list(validDiagnostic)(diagnostics));
	const omission = shape({ ...pointer, reason: v => str(v) && Object.hasOwn(reasons, v),
		content_hash: v => v === "" || hash(v), chars: count });
	check(shape({ total: count, truncated: count, counts: shape(reasons), items: list(omission) })(omissions));
	check(omissions.total === omissions.items.length + omissions.truncated &&
		omissions.total === Object.values(omissions.counts).reduce((a, b) => a + b, 0));
	for (const item of omissions.items) {
		if (item.reason === "secret_file") check(item.source === "vault" && item.content_hash === "" && item.chars === 0);
		else check(hash(item.content_hash));
	}
	const expand = shape({ ...pointer, reason: v => v === "budget" || v === "max_items", expand_args: strings });
	check(shape({ scope: validScope, base_args: strings, item_hashes: record,
		expand_pointers: list(expand), expand_pointers_truncated: count })(recovery));
}

function validateMetadata({ result, items, scope, ...rest }) {
	const allowed = ["schema_version", "mode", "read_only", "project", "query", "budget",
		"constraints", "omissions", "recovery", "security", "diagnostics"];
	check(result && Object.keys(result).every(key => allowed.includes(key)));
	check(Object.keys(rest).every(key => ["version", "notes"].includes(key)) && result?.schema_version === 1 &&
		result.mode === "retrieve" && result.read_only === true && result.project === scope.project &&
		typeof result.query === "string" && strings(result.constraints));
	validateNested(result);
	const { scope: recovered, item_hashes: hashes } = result.recovery;
	check(recovered.project === scope.project && encode(recovered.constraints) === encode(result.constraints));
	check(Object.keys(hashes).length === items.length);
	const seen = new Set();
	for (const item of items) {
		check(validItem(item) && item.id && !seen.has(item.id) &&
			item.ref.source === item.source && Object.hasOwn(hashes, item.id));
		seen.add(item.id);
	}
}


function load(store, id, scope, allowMissing = false) {
	check(/^[a-f0-9]{64}$/.test(id), "invalid snapshot id");
	const file = path.join(store, id + ".json");
	const stat = fs.lstatSync(file, { throwIfNoEntry: !allowMissing });
	if (!stat) {
		check(fs.lstatSync(store).isDirectory());
		return null;
	}
	check(stat.isFile() && stat.size <= LIMIT);
	const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
	try {
		const opened = fs.fstatSync(fd);
		check(opened.dev === stat.dev && opened.ino === stat.ino && opened.isFile());
		const raw = read(fd);
		check(sha256Hex(raw) === id, "snapshot checksum mismatch");
		const data = parse(raw);
		check(data?.version === 1 && encode(data.scope) === encode(scope), "snapshot scope mismatch");
		check(encode(clean(data)) === raw && Array.isArray(data.items), "invalid snapshot payload");
		validateMetadata(data);
		check(encode(mergeNotes(null, data.notes, scope)) === encode(data.notes));
		for (const item of data.items) check(item.content_hash === sha256Hex(item.content) &&
			data.result.recovery.item_hashes[item.id] === item.content_hash, "stale item hash");
		return { mode: "full", id, data };
	} finally { fs.closeSync(fd); }
}

function save(store, full) {
	const file = path.join(store, full.id + ".json");
	const tmp = path.join(store, randomUUID() + ".tmp");
	const fd = fs.openSync(tmp, "wx", 0o600);
	try {
		try {
			fs.writeFileSync(fd, encode(full.data));
			fs.fsyncSync(fd);
		} finally { fs.closeSync(fd); }
		try { fs.linkSync(tmp, file); }
		catch (err) {
			if (err.code !== "EEXIST") throw err;
			load(store, full.id, full.data.scope);
		}
	} finally { fs.unlinkSync(tmp); }
}

function difference(previous, full, recoveryBytes) {
	const before = previous.data;
	const after = full.data;
	const old = new Map(before.items.map(i => [i.id, i]));
	const order = after.items.map(i => i.id);
	const ids = new Set(order);
	if (old.size !== before.items.length || ids.size !== order.length) return full;
	const patch = {};
	for (const [key, value] of Object.entries(after)) {
		if (key === "items" || encode(before[key]) === encode(value)) continue;
		if (key !== "result") patch[key] = value;
		else patch.result = Object.fromEntries(Object.entries(value)
			.filter(([k, v]) => encode(before.result[k]) !== encode(v)));
	}
	const delta = {
		mode: "delta", prior: previous.id, id: full.id, patch, order,
		items: after.items.filter(i => encode(old.get(i.id)) !== encode(i)),
		removed: [...old.keys()].filter(id => !ids.has(id)),
		fullBytes: size(full), bytes: 0,
	};
	while (delta.bytes !== size(delta)) delta.bytes = size(delta);
	return delta.bytes + recoveryBytes < delta.fullBytes ? delta : full;
}

function effectiveConstraints(o, notes) {
	if (process.env.SB_CONTEXT_PREFERENCES !== "1") return o.constraints;
	const winners = new Map();
	for (const level of ["session", "task", "project", "provider", "global"]) {
		for (const record of notes.preferences) {
			if (record.scope !== level || record.invalidated || winners.has(record.key)) continue;
			winners.set(record.key, record);
		}
	}
	return [...o.constraints, ...Array.from(winners.values(), p => encode(p))];
}

function retrieveSnapshot(o, retrieve, previous, notes, scope) {
	const opts = { ...o, projectRoot: o.projectRoot.trim(), changedOnly: false,
		constraints: effectiveConstraints(o, notes) };
	if (process.env.SB_CONTEXT_DELIVERED !== "1") return clean(retrieve(opts));
	check(scope.session && !o.expandIds.length && redactText(o.query) === o.query,
		"delivery history requires session and an unredacted query without expansion");
	const prior = o.changedOnly ? previous?.data : null;
	const retained = new Set();
	const hashes = Object.fromEntries((prior?.items || []).map(i => [i.id, i.content_hash]));
	const result = clean(retrieve({ ...opts, changedOnly: Boolean(prior),
		hashesJson: encode(hashes), onUnchanged: id => retained.add(id) }));
	const current = result.recovery.scope;
	check(!encode(current).includes("[REDACTED]"), "ambiguous delivery scope");
	if (prior) {
		check(prior.result.query === result.query &&
			encode(prior.result.recovery.scope) === encode(current), "delivery scope or query mismatch");
		const kept = prior.items.filter(item => retained.has(item.id));
		result.items = [...kept, ...result.items];
	}
	return result;
}

function snapshot(o, retrieve) {
	const { recoveryBytes = 0 } = o;
	check(Number.isSafeInteger(recoveryBytes) && recoveryBytes >= 0, "invalid recovery bytes");
	check(o.format === "json" && o.mode === "retrieve" && !o.hashesJson && !o.hashesFile);
	check(Boolean(o.snapshot) !== Boolean(o.recover) && (!o.prior || o.snapshot));
	check(!o.retryFull || (o.snapshot && o.changedOnly && o.prior),
		"--retry-full requires --snapshot --prior ID --changed-only");
	check(!o.changedOnly || o.prior, "--changed-only requires --prior for snapshots");
	const scope = scopeFor(o);
	const store = fs.realpathSync.native(o.store);
	check(!o.notesStdin || o.snapshot);
	check(!Object.hasOwn(o, "prior") || o.prior);
	check(!Object.hasOwn(o, "recover") || o.recover);
	if (o.recover) return load(store, o.recover, scope);
	const previous = o.prior && load(store, o.prior, scope, o.retryFull);
	const input = o.notesStdin ? parse(read(0)) : {};
	const notes = mergeNotes(previous?.data.notes, input, scope);
	const result = retrieveSnapshot(o, retrieve, previous, notes, scope);
	for (const item of result.items) {
		item.content_hash = sha256Hex(item.content);
		result.recovery.item_hashes[item.id] = item.content_hash;
	}
	const { items, ...metadata } = result;
	const data = { version: 1, scope, notes, result: metadata, items };
	check(Buffer.byteLength(encode(data)) <= LIMIT, "snapshot exceeds 1 MiB, reduce retrieval or notes");
	const full = { mode: "full", id: digest(data), data };
	save(store, full);
	return o.changedOnly && previous ? difference(previous, full, recoveryBytes) : full;
}

module.exports = { snapshot };
