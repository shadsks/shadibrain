#!/usr/bin/env node
// shadibrain refine lesson store: evidence-backed, reviewable, tamper-checked,
// rollbackable post-task rule and prompt distillation.
// Session scope by default; promoting to global requires an explicit --go "<quote>".
// Every path stays confined under the store root (symlink/junction/hardlink hardened).
// Zero runtime dependencies.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { parseArgs } = require("util");
const { shadibrainHome } = require("./config");
const { vaultDir, dateOf } = require("./lib");

const KINDS = ["prompt", "memory", "skill-description", "subagent-spec"];
const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const BAD_TITLE_RE = /[\u0000-\u001f\u007f\u0085\u2028\u2029|]/;
const RESERVED_PROMPT_IDS = new Set([
	"guardrails",
	"shadibrain",
	"skill-router",
	"status",
	"base",
]);
const FIELDS = [
	"id",
	"kind",
	"title",
	"scope",
	"version",
	"created",
	"updated",
	"source_session",
	"evidence",
	"sha256",
];
const PROPOSAL_KEYS = ["summary", "evidence", "edits"];
const EDIT_KEYS = ["action", "kind", "id", "title", "content", "before"];
const INVERSE = { create: "delete", delete: "create", update: "update" };

const MAX_CONTENT = 1200;
const MAX_EDITS = 5;
const MAX_EVIDENCE_ITEM = 300;
const MAX_TITLE = 80;
const LOCK_STALE_MS = 90000;
const LOCK_WAIT_MS = 2000;
const REFINE_LINE_CAP = 300;

const EVIDENCE_FORMS = [
	/^\S+:\d+(?:-\d+)?$/,
	/^(?:note|vault):\s*\S.*$/i,
	/^["\u201c][\s\S]+["\u201d]$/,
];

class RefineError extends Error {}

const fail = (msg) => {
	throw new RefineError(msg);
};
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const norm = (s) =>
	String(s)
		.replace(/^\uFEFF/, "")
		.replace(/\r\n?/g, "\n")
		.trim();
const nowIso = () => new Date().toISOString();
const readText = (f) => {
	try {
		return fs.readFileSync(f, "utf8");
	} catch (e) {
		if (e.code === "ENOENT") return null;
		throw e;
	}
};

function defaultRoot() {
	const env = (process.env.SHADIBRAIN_REFINE_ROOT || "").trim();
	return env ? path.resolve(env) : path.join(shadibrainHome(), "refine");
}

function runVaultNote(id, title, body) {
	const base = vaultDir();
	if (!base) {
		throw new Error(
			"vault directory not configured (set SHADIBRAIN_VAULT or memory.vaultDir)",
		);
	}
	const rel = `Notes/ShadiBrain/${id}.md`;
	const file = path.join(base, "Notes", "ShadiBrain", `${id}.md`);
	const text = [
		"---",
		"categories:",
		'  - "[[ShadiBrain]]"',
		`created: ${dateOf()}`,
		"---",
		`# ${title}`,
		"",
		body,
		"",
	].join("\n");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	try {
		fs.writeFileSync(file, text, { flag: "wx" });
	} catch (e) {
		throw new Error(e.code === "EEXIST" ? `note exists: ${rel}` : e.message);
	}
	return rel;
}

const defaultCtx = () => ({ root: defaultRoot(), vaultNote: runVaultNote });

// ---- path confinement ----
function assertInside(base, p) {
	const rel = path.relative(base, p);
	if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
		fail(`path outside the store root: ${p}`);
	}
}

function scopeDir(root, scope) {
	const m = /^session:(.+)$/.exec(scope);
	if (m && !LABEL_RE.test(m[1])) fail("invalid session label");
	if (!m && scope !== "global") fail(`bad scope: ${scope}`);
	const dir = path.resolve(root, m ? path.join("session", m[1]) : "global");
	assertInside(root, dir);
	return dir;
}

function resolveTarget(root, dir, kind, id) {
	const p = path.resolve(dir, kind, `${id}.md`);
	assertInside(root, dir);
	assertInside(dir, p);
	return p;
}

function assertReal(root, dir) {
	assertInside(fs.realpathSync(root), fs.realpathSync(dir));
}

function mkdirReal(root, dir) {
	if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true });
	let parent = dir;
	while (!fs.existsSync(parent)) parent = path.dirname(parent);
	const [realRoot, realParent] = [
		fs.realpathSync(root),
		fs.realpathSync(parent),
	];
	if (path.relative(realRoot, realParent)) assertInside(realRoot, realParent);
	fs.mkdirSync(dir, { recursive: true });
	assertReal(root, dir);
}

// ---- lesson format ----
function render(meta, body) {
	return `---\n${FIELDS.map((k) => `${k}: ${meta[k]}`).join("\n")}\n---\n${body}\n`;
}

function parse(text) {
	const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
	if (!m) fail("lesson file has no frontmatter");
	const meta = Object.fromEntries(
		m[1].split("\n").map((l) => {
			const idx = l.indexOf(": ");
			return idx === -1 ? [l, ""] : [l.slice(0, idx), l.slice(idx + 2)];
		}),
	);
	return { meta, body: m[2].replace(/\n$/, "") };
}

// ---- validation ----
function checkRef(kind, id) {
	if (!KINDS.includes(kind)) fail(`kind must be one of: ${KINDS.join(", ")}`);
	if (typeof id !== "string" || !ID_RE.test(id)) fail(`id must match ${ID_RE}`);
	if (kind === "prompt" && RESERVED_PROMPT_IDS.has(id)) {
		fail(`reserved prompt id: ${id}`);
	}
}

function checkContent(kind, title, content) {
	if (
		typeof title !== "string" ||
		!title.trim() ||
		title.length > MAX_TITLE ||
		BAD_TITLE_RE.test(title)
	) {
		fail(
			`title must be 1 line, 1 to ${MAX_TITLE} chars, no control chars or |`,
		);
	}
	if (typeof content !== "string" || !content.trim()) {
		fail("content is required");
	}
	if (content.length > MAX_CONTENT) {
		fail(`content is over ${MAX_CONTENT} chars`);
	}
	const c = norm(content);
	if (kind === "subagent-spec" && /^---[ \t]*(\n|$)/.test(c)) {
		fail(
			"subagent-spec content must not start with a --- frontmatter block (tools, model, hooks)",
		);
	}
	const blocks = [...c.matchAll(/(?:^|\n)---[ \t]*\n([\s\S]*?)\n---/g)];
	if (
		kind === "skill-description" &&
		blocks.some(
			(m) => /^\s*name\s*:/m.test(m[1]) && /^\s*description\s*:/m.test(m[1]),
		)
	) {
		fail("skill-description content must not carry SKILL.md frontmatter");
	}
}

function checkEvidence(ev) {
	const items = (Array.isArray(ev) ? ev : [ev]).filter(
		(s) => s !== undefined && s !== null,
	);
	if (!items.length || items.some((s) => typeof s !== "string" || !s.trim())) {
		fail("evidence is required: file:line, vault note, or a quote");
	}
	const clean = items.map((s) => s.replace(/\s+/g, " ").trim());
	if (clean.some((s) => s.length > MAX_EVIDENCE_ITEM)) {
		fail(`each evidence item must be ${MAX_EVIDENCE_ITEM} chars or less`);
	}
	if (clean.some((s) => s.includes(" | "))) {
		fail('an evidence item must not contain " | " (store separator)');
	}
	if (!clean.some((s) => EVIDENCE_FORMS.some((re) => re.test(s)))) {
		fail(
			"evidence needs a file:line, a vault note (note:<name>), or a quoted text",
		);
	}
	return clean;
}

function onlyKeys(obj, keys, what) {
	if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
		fail(`${what} must be an object`);
	}
	if ("path" in obj) fail(`${what} field "path" is not allowed`);
	for (const k of Object.keys(obj)) {
		if (!keys.includes(k)) fail(`unknown field in ${what}: ${k}`);
	}
}

function checkEdit(e) {
	onlyKeys(e, EDIT_KEYS, "edit");
	if (!INVERSE[e.action]) fail("edit action must be create, update or delete");
	checkRef(e.kind, e.id);
	if (e.action !== "delete") checkContent(e.kind, e.title, e.content);
	if (e.action !== "create" && typeof e.before !== "string") {
		fail(`${e.action} needs "before" (the current content)`);
	}
}

function checkProposal(p) {
	onlyKeys(p, PROPOSAL_KEYS, "proposal");
	if (typeof p.summary !== "string" || !p.summary.trim()) {
		fail("summary is required");
	}
	if (!Array.isArray(p.edits) || !p.edits.length) {
		fail("proposal needs at least one edit");
	}
	if (p.edits.length > MAX_EDITS) {
		fail(`at most ${MAX_EDITS} edits per proposal`);
	}
	p.edits.forEach(checkEdit);
	return {
		summary: p.summary.trim(),
		evidence: checkEvidence(p.evidence),
		edits: p.edits,
	};
}

const needLabel = (label) =>
	(
		label ||
		fail("session label required: pass --session or run inside Claude Code")
	).toLowerCase();

// ---- locked, atomic writes ----
const sleep = (ms) =>
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function dropStale(lock) {
	try {
		const seen = fs.readFileSync(lock, "utf8");
		if (
			Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS &&
			fs.readFileSync(lock, "utf8") === seen
		) {
			fs.rmSync(lock, { force: true });
		}
	} catch {
		// Lock already vanished
	}
}

function withLock(ctx, dir, fn) {
	mkdirReal(ctx.root, dir);
	const lock = path.join(dir, ".lock");
	const token = crypto.randomBytes(8).toString("hex");
	const deadline = Date.now() + (ctx.lockWaitMs ?? LOCK_WAIT_MS);
	for (;;) {
		try {
			fs.writeFileSync(lock, token, { flag: "wx" });
			break;
		} catch (e) {
			if (e.code !== "EEXIST") throw e;
			dropStale(lock);
			if (Date.now() > deadline) fail(`store is locked: ${lock}`);
			sleep(25);
		}
	}
	try {
		return fn();
	} finally {
		if (readText(lock) === token) fs.rmSync(lock, { force: true });
	}
}

function writeText(file, text) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${crypto.randomBytes(8).toString("hex")}.tmp`;
	try {
		fs.writeFileSync(tmp, text, { flag: "wx" });
		fs.renameSync(tmp, file);
	} catch (e) {
		fs.rmSync(tmp, { force: true });
		throw e;
	}
}

function appendRow(file, row) {
	if (fs.existsSync(file) && fs.statSync(file).nlink > 1) {
		fail(`history file has more than one hard link: ${file}`);
	}
	const prev = readText(file);
	fs.appendFileSync(
		file,
		`${prev && !prev.endsWith("\n") ? "\n" : ""}${JSON.stringify(row)}\n`,
	);
}

const setText = (file, text) =>
	text === null ? fs.rmSync(file, { force: true }) : writeText(file, text);

function commit(ctx, dir, scope, build) {
	return withLock(ctx, dir, () => {
		const { summary, evidence, edits, extra } = build();
		const file = (e) => resolveTarget(ctx.root, dir, e.kind, e.id);
		for (const e of edits) {
			const f = file(e);
			mkdirReal(ctx.root, path.dirname(f));
			if (readText(f) !== e.before) {
				fail(`stale edit: ${e.kind}/${e.id} changed since the snapshot`);
			}
			const other = e.before === null && findLesson(ctx, dir, e.id);
			if (other) fail(`lesson ${e.id} already exists (${other.kind})`);
		}
		const rid = `r${Date.now().toString(36)}${crypto.randomBytes(3).toString("hex")}`;
		const row = {
			rid,
			id: edits[0].id,
			date: nowIso(),
			scope,
			summary,
			evidence,
			edits,
			...extra,
		};
		const done = [];
		try {
			for (const e of edits) {
				setText(file(e), e.after);
				done.push(e);
			}
			appendRow(path.join(dir, "history.jsonl"), row);
		} catch (err) {
			for (const e of done.reverse()) setText(file(e), e.before);
			throw err;
		}
		return row;
	});
}

// ---- lookups & deduplication ----
function findLesson(ctx, dir, id) {
	for (const kind of KINDS) {
		const text = readText(resolveTarget(ctx.root, dir, kind, id));
		if (text !== null) return { kind, text };
	}
	return null;
}

function lessonFiles(dir) {
	return KINDS.flatMap((kind) => {
		const kdir = path.join(dir, kind);
		return (fs.existsSync(kdir) ? fs.readdirSync(kdir).sort() : [])
			.filter((n) => n.endsWith(".md"))
			.map((n) => ({
				kind,
				id: n.slice(0, -3),
				text: readText(path.join(kdir, n)),
			}));
	});
}

function findDuplicateContent(ctx, dir, bodyHash, excludeId) {
	const dirs = [
		["session", dir],
		["global", scopeDir(ctx.root, "global")],
	];
	for (const [scopeName, d] of dirs) {
		if (!fs.existsSync(d)) continue;
		for (const item of lessonFiles(d)) {
			if (item.id === excludeId) continue;
			try {
				const parsed = parse(item.text);
				if (sha(parsed.body) === bodyHash) {
					return { scope: scopeName, kind: item.kind, id: item.id };
				}
			} catch {
				// Ignore unparseable files during dedupe scan
			}
		}
	}
	return null;
}

const readRows = (file) =>
	(readText(file) || "")
		.split("\n")
		.filter(Boolean)
		.map((l) => {
			try {
				return JSON.parse(l);
			} catch {
				return null;
			}
		})
		.filter(Boolean);

function findRow(root, rid) {
	const sdir = path.join(root, "session");
	const dirs = [
		["global", path.join(root, "global")],
		...(fs.existsSync(sdir) ? fs.readdirSync(sdir) : []).map((d) => [
			`session:${d}`,
			path.join(sdir, d),
		]),
	];
	for (const [scope, dir] of dirs) {
		const row = readRows(path.join(dir, "history.jsonl")).find(
			(r) => r.rid === rid,
		);
		if (!row) continue;
		if (String(row.scope).toLowerCase() !== scope.toLowerCase()) {
			fail(
				`history row ${rid} claims scope ${row.scope} but lives in ${scope}`,
			);
		}
		return row;
	}
	return null;
}

function lastAfter(dir) {
	const last = new Map();
	for (const r of readRows(path.join(dir, "history.jsonl"))) {
		if (Array.isArray(r.edits)) {
			for (const e of r.edits) last.set(`${e.kind}/${e.id}`, e.after);
		}
	}
	return last;
}

function verifiedBody(text) {
	const { meta, body } = parse(text);
	return sha(body) === meta.sha256 ? body : null;
}

// ---- commands ----
function planEdit(ctx, dir, scope, label, ev, e, opts = {}) {
	const found = findLesson(ctx, dir, e.id);
	if (e.action === "create" && found) {
		fail(`lesson ${e.id} already exists (${found.kind}); use update`);
	}
	if (e.action !== "create" && (!found || found.kind !== e.kind)) {
		fail(`lesson ${e.kind}/${e.id} not found`);
	}
	const old = found && parse(found.text);
	if (old && norm(e.before ?? old.body) !== old.body) {
		fail(`stale edit: ${e.kind}/${e.id} no longer matches "before"`);
	}
	const edit = {
		action: e.action,
		kind: e.kind,
		id: e.id,
		before: found ? found.text : null,
		after: null,
	};
	if (e.action === "delete") return edit;

	const body = norm(e.content);
	const bodyHash = sha(body);
	if (opts.dedupe && e.action === "create") {
		const dup = findDuplicateContent(ctx, dir, bodyHash, e.id);
		if (dup) {
			fail(
				`duplicate lesson content matches ${dup.scope} ${dup.kind}/${dup.id}`,
			);
		}
	}

	const now = nowIso();
	const meta = {
		id: e.id,
		kind: e.kind,
		title: e.title.trim(),
		scope,
		version: old ? Number(old.meta.version) + 1 : 1,
		created: old ? old.meta.created : now,
		updated: now,
		source_session: label,
		evidence: ev.join(" | "),
		sha256: bodyHash,
	};
	return { ...edit, after: render(meta, body) };
}

function apply(ctx, proposal, label, opts = {}) {
	const p = checkProposal(proposal);
	const lab = needLabel(label);
	const scope = `session:${lab}`;
	const dir = scopeDir(ctx.root, scope);

	const planAll = () => {
		if (new Set(p.edits.map((e) => e.id)).size < p.edits.length) {
			fail("a lesson id appears twice in one proposal");
		}
		if (opts.dedupe) {
			const seenHashes = new Set();
			for (const e of p.edits) {
				if (e.action === "delete") continue;
				const h = sha(norm(e.content));
				if (seenHashes.has(h)) {
					fail(`duplicate lesson content within proposal (${e.id})`);
				}
				seenHashes.add(h);
			}
		}
		const edits = p.edits.map((e) =>
			planEdit(ctx, dir, scope, lab, p.evidence, e, opts),
		);
		return { summary: p.summary, evidence: p.evidence, edits, extra: {} };
	};

	if (opts.dryRun) {
		const planned = planAll();
		return {
			dryRun: true,
			scope,
			summary: planned.summary,
			evidence: planned.evidence,
			edits: planned.edits.map((e) => ({
				action: e.action,
				kind: e.kind,
				id: e.id,
				hasBefore: e.before !== null,
				hasAfter: e.after !== null,
			})),
		};
	}

	return commit(ctx, dir, scope, planAll);
}

function indexAfter(ctx, row) {
	try {
		index(ctx);
		return row;
	} catch (e) {
		return {
			...row,
			warning: `change written, but index failed (${e.message}). Run: shadibrain refine index`,
		};
	}
}

function promote(ctx, id, label, go) {
	const quote = String(go || "").trim();
	if (!quote) fail('promote needs --go "<the user go quote>"');
	const lab = needLabel(label);
	const sdir = scopeDir(ctx.root, `session:${lab}`);
	const gdir = scopeDir(ctx.root, "global");
	const src =
		typeof id === "string" && ID_RE.test(id) && findLesson(ctx, sdir, id);
	if (!src) fail(`session lesson ${id} not found`);
	const { meta, body } = parse(src.text);
	if (sha(body) !== meta.sha256) {
		fail(`session lesson ${id} sha256 mismatch (hand edit?): re-apply it`);
	}
	checkRef(src.kind, id);
	checkContent(src.kind, meta.title, body);
	const evidence = checkEvidence(String(meta.evidence).split(" | "));
	if (lastAfter(sdir).get(`${src.kind}/${id}`) !== src.text) {
		fail(
			`session lesson ${id} differs from its history (hand edit?): re-apply it`,
		);
	}

	let notePath = null;
	try {
		const row = commit(ctx, gdir, "global", () => {
			const dup = findLesson(ctx, gdir, id);
			if (dup) fail(`global lesson ${id} already exists (${dup.kind})`);
			let gbody = body;
			if (src.kind === "memory") {
				try {
					notePath = ctx.vaultNote(id, meta.title, body);
				} catch (e) {
					fail(
						`vault note failed (${String(e.message).split("\n")[0]}). Nothing was changed.`,
					);
				}
				gbody = `vault:${notePath}`;
			}
			const now = nowIso();
			const gmeta = {
				id,
				kind: src.kind,
				title: meta.title,
				scope: "global",
				version: 1,
				created: now,
				updated: now,
				source_session: lab,
				evidence: evidence.join(" | "),
				sha256: sha(gbody),
			};
			const edits = [
				{
					action: "create",
					kind: src.kind,
					id,
					before: null,
					after: render(gmeta, gbody),
				},
			];
			return {
				summary: `promote ${id} from session:${lab}`,
				evidence,
				edits,
				extra: { approvedBy: quote },
			};
		});
		return indexAfter(ctx, row);
	} catch (e) {
		if (notePath) {
			e.message += ` (vault note ${notePath} was written: delete it)`;
		}
		throw e;
	}
}

function rollback(ctx, rid) {
	const row = findRow(ctx.root, rid);
	if (!row) fail(`no history row ${rid}`);
	if (!Array.isArray(row.edits)) fail(`history row ${rid} has no edits`);
	const dir = scopeDir(ctx.root, row.scope);
	const edits = row.edits
		.slice()
		.reverse()
		.map((e) => {
			checkRef(e.kind, e.id);
			return {
				action: INVERSE[e.action],
				kind: e.kind,
				id: e.id,
				before: e.after,
				after: e.before,
			};
		});
	if (
		row.scope === "global" &&
		!row.approvedBy &&
		edits.some((e) => e.action === "create")
	) {
		fail(
			`rollback ${rid} would create a global lesson, but the original row has no approvedBy (go quote)`,
		);
	}
	const out = commit(ctx, dir, row.scope, () => ({
		summary: `rollback of ${rid}`,
		evidence: row.evidence,
		edits,
		extra: { rollbackOf: rid },
	}));
	return row.scope === "global" ? indexAfter(ctx, out) : out;
}

function show(ctx, id, label) {
	if (typeof id !== "string" || !ID_RE.test(id)) fail(`id must match ${ID_RE}`);
	const gdir = scopeDir(ctx.root, "global");
	const found = findLesson(ctx, gdir, id);
	const inGlobal = Boolean(found);
	const hit =
		found ||
		(label
			? findLesson(ctx, scopeDir(ctx.root, `session:${needLabel(label)}`), id)
			: null);
	if (!hit) fail(`lesson ${id} not found`);
	if (inGlobal && lastAfter(gdir).get(`${hit.kind}/${id}`) !== hit.text) {
		fail(`lesson ${id} differs from its history (hand edit?): not shown`);
	}
	return (
		verifiedBody(hit.text) ??
		fail(`lesson ${id} sha256 mismatch (hand edit?): not shown`)
	);
}

function index(ctx) {
	const gdir = scopeDir(ctx.root, "global");
	const last = lastAfter(gdir);
	const lines = [];
	const skipped = [];
	for (const { kind, id, text } of lessonFiles(gdir)) {
		if (last.get(`${kind}/${id}`) !== text) {
			skipped.push({
				id,
				kind,
				reason: "differs from history (hand edit or no record)",
			});
		} else {
			lines.push(
				`- ${id} | ${kind} | ${parse(text).meta.title} | global/${kind}/${id}.md`,
			);
		}
	}
	const body = `# Refine lessons (generated by shadibrain refine index; do not edit)\nLoad one with: shadibrain refine show <id>. Do not read lesson files raw: show refuses tampered ones.\n${lines
		.sort()
		.map((l) => `${l}\n`)
		.join("")}`;
	withLock(ctx, gdir, () => writeText(path.join(gdir, "INDEX.md"), body));
	return { count: lines.length, skipped };
}

function list(ctx, label) {
	const scopes = [["global", scopeDir(ctx.root, "global")]];
	if (label) {
		scopes.unshift([
			"session",
			scopeDir(ctx.root, `session:${needLabel(label)}`),
		]);
	}
	return scopes.flatMap(([name, dir]) =>
		lessonFiles(dir).map(({ kind, id, text }) => {
			const { meta } = parse(text);
			return `${name} | ${kind} | ${id} | v${meta.version} | ${meta.title}`;
		}),
	);
}

// Fast SessionStart summary line (<=300 chars): drops duplicate IDs and tampered lessons.
function refineLine(indexPath) {
	const raw = readText(indexPath);
	if (!raw) return "";
	const gdir = path.dirname(indexPath);
	const last = lastAfter(gdir);
	const seen = new Set();
	const verifiedIds = [];

	for (const line of raw.split(/\r?\n/)) {
		const m = /^- ([a-z0-9][a-z0-9-]*) \| ([a-z-]+) \| /.exec(line);
		if (!m) continue;
		const [, id, kind] = m;
		if (seen.has(id) || !KINDS.includes(kind)) continue;
		seen.add(id);
		const expected = last.get(`${kind}/${id}`);
		if (!expected) continue;
		const actual = readText(path.join(gdir, kind, `${id}.md`));
		if (actual !== expected) continue;
		try {
			if (verifiedBody(actual) === null) continue;
		} catch {
			continue;
		}
		verifiedIds.push(id);
	}

	if (!verifiedIds.length) return "";
	const prefix = `Refine lessons (${verifiedIds.length}): read ~/.claude/shadibrain/refine/global/INDEX.md when a task matches: `;
	let out = prefix;
	for (let i = 0; i < verifiedIds.length; i++) {
		const piece = (i === 0 ? "" : ", ") + verifiedIds[i];
		if (out.length + piece.length > REFINE_LINE_CAP - 5) {
			out += ", ...";
			break;
		}
		out += piece;
	}
	return out;
}

// ---- CLI ----
const warn = (row) => {
	if (row && row.warning) {
		process.stderr.write(`refine: warning: ${row.warning}\n`);
	}
};

const COMMANDS = {
	apply(ctx, arg, label, _go, opts) {
		let proposal;
		try {
			proposal = JSON.parse(fs.readFileSync(String(arg), "utf8"));
		} catch (e) {
			fail(`cannot read proposal JSON: ${e.message}`);
		}
		const row = apply(ctx, proposal, label, opts);
		if (opts.json) return JSON.stringify(row, null, 2);
		if (row.dryRun) {
			return `dry-run valid (${row.edits.length} edits, ${row.scope})`;
		}
		return `applied rid ${row.rid} (${row.edits.length} edits, ${row.scope})`;
	},
	list(ctx, _arg, label, _go, opts) {
		const rows = list(ctx, label);
		return opts.json
			? JSON.stringify(rows, null, 2)
			: rows.join("\n") || "(no lessons)";
	},
	promote(ctx, arg, label, go, opts) {
		const row = promote(ctx, arg, label, go);
		warn(row);
		return opts.json
			? JSON.stringify(row, null, 2)
			: `promoted ${row.id} rid ${row.rid} (global)`;
	},
	rollback(ctx, arg, _label, _go, opts) {
		const row = rollback(ctx, arg);
		warn(row);
		return opts.json
			? JSON.stringify(row, null, 2)
			: `rolled back ${arg} as rid ${row.rid}`;
	},
	show(ctx, arg, label, _go, opts) {
		const body = show(ctx, arg, label);
		return opts.json ? JSON.stringify({ id: arg, body }, null, 2) : body;
	},
	index(ctx, _arg, _label, _go, opts) {
		const r = index(ctx);
		if (opts.json) return JSON.stringify(r, null, 2);
		return [
			...r.skipped.map((s) => `skipped ${s.kind}/${s.id}: ${s.reason}`),
			`indexed ${r.count} global lessons`,
		].join("\n");
	},
};

function main(argv = process.argv.slice(2), env = process.env) {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			session: { type: "string" },
			go: { type: "string" },
			"dry-run": { type: "boolean", default: false },
			dedupe: { type: "boolean", default: false },
			json: { type: "boolean", default: false },
		},
	});
	const [cmd, arg] = positionals;
	if (!Object.hasOwn(COMMANDS, cmd)) {
		fail(`usage: shadibrain refine ${Object.keys(COMMANDS).join("|")} [arg]`);
	}
	const out = COMMANDS[cmd](
		defaultCtx(),
		arg,
		values.session || env.CLAUDE_CODE_SESSION_ID,
		values.go,
		{
			dryRun: values["dry-run"],
			dedupe: values.dedupe,
			json: values.json,
		},
	);
	console.log(out);
}

if (require.main === module) {
	try {
		main(process.argv.slice(2), process.env);
	} catch (e) {
		process.stderr.write(
			`refine: ${e instanceof RefineError ? e.message : `unexpected: ${e.message}`}\n`,
		);
		process.exitCode = 1;
	}
}

module.exports = {
	apply,
	promote,
	rollback,
	index,
	list,
	show,
	verifiedBody,
	lastAfter,
	refineLine,
	findDuplicateContent,
	LOCK_STALE_MS,
	MAX_CONTENT,
	MAX_EDITS,
	MAX_EVIDENCE_ITEM,
	MAX_TITLE,
	resolveTarget,
	RefineError,
	defaultCtx,
	KINDS,
	main,
};
