#!/usr/bin/env node
// shadibrain plugin manual-only frontmatter enforcer (`shadibrain pm-manual`).
// Sets `disable-model-invocation: true` in the YAML frontmatter of cached plugin
// SKILL.md and commands/*.md files so heavy plugin packs leave session context
// while remaining invocable via /plugin:name. Never modifies marketplace git clones.
// Idempotent, atomic, and preserves BOM and CRLF/LF line endings. Zero dependencies.

const fs = require("fs");
const path = require("path");
const { claudeDir } = require("./config");
const { atomicWrite } = require("./lib");

const FLAG = "disable-model-invocation";
const DEFAULT_PLUGIN = "pm-skills";
const SKIP_DIRS = new Set([".git", "node_modules"]);
const BOM = String.fromCharCode(0xfeff);

// group1 opening fence, group2 optional body (ends with newline), group3 closing fence
const FM_RE = /^(---[ \t]*\r?\n)([\s\S]*?\r?\n)?(---[ \t]*)(?=\r?\n|$)/;
const FLAG_RE = new RegExp(`^${FLAG}[ \\t]*:[ \\t]*([^\\r\\n]*)$`, "m");
const FLAG_LINE_RE = new RegExp(`^${FLAG}[ \\t]*:[^\\r\\n]*(?:\\r?\\n)?`, "m");
// Unquoted `true` (case-insensitive, optional YAML comment). Quoted "true" is a string, not a boolean.
const TRUE_RE = /^true[ \t]*(#.*)?$/i;

function defaultPluginsDir(baseClaudeDir) {
	return path.join(
		baseClaudeDir ? path.resolve(baseClaudeDir) : claudeDir(),
		"plugins",
	);
}

function hasManualFlag(input) {
	const text = String(input || "").replace(/^\uFEFF/, "");
	const m = FM_RE.exec(text);
	if (!m) return false;
	const cur = FLAG_RE.exec(m[2] || "");
	return Boolean(cur && TRUE_RE.test(cur[1]));
}

// Returns updated markdown with `disable-model-invocation: true`, or null if already set.
function withFlag(input) {
	const raw = String(input || "");
	const bom = raw.startsWith(BOM) ? BOM : "";
	const text = raw.slice(bom.length);
	const eol = text.includes("\r\n") ? "\r\n" : "\n";
	const m = FM_RE.exec(text);
	if (!m) return `${bom}---${eol}${FLAG}: true${eol}---${eol}${text}`;

	const body = m[2] || "";
	const cur = FLAG_RE.exec(body);
	let newBody;
	if (!cur) {
		newBody = `${body}${FLAG}: true${eol}`;
	} else if (TRUE_RE.test(cur[1])) {
		return null;
	} else {
		newBody = body.replace(FLAG_RE, `${FLAG}: true`);
	}
	return bom + m[1] + newBody + text.slice(m[1].length + body.length);
}

// Reversible transition: removes `disable-model-invocation` from frontmatter, or returns null if absent.
function withoutFlag(input) {
	const raw = String(input || "");
	const bom = raw.startsWith(BOM) ? BOM : "";
	const text = raw.slice(bom.length);
	const m = FM_RE.exec(text);
	if (!m) return null;

	const body = m[2] || "";
	if (!FLAG_LINE_RE.test(body)) return null;
	const newBody = body.replace(FLAG_LINE_RE, "");
	return bom + m[1] + newBody + text.slice(m[1].length + body.length);
}

function collect(dir, out) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (!SKIP_DIRS.has(entry.name)) collect(full, out);
		} else if (
			entry.name === "SKILL.md" ||
			(entry.name.endsWith(".md") && path.basename(dir) === "commands")
		) {
			out.push(full);
		}
	}
}

function resolveTargetRoots(pluginsDir, opts) {
	const cacheDir = path.join(pluginsDir, "cache");
	if (opts.allPlugins) {
		if (!fs.existsSync(cacheDir)) return { roots: [], plugins: [] };
		const entries = fs
			.readdirSync(cacheDir, { withFileTypes: true })
			.filter((e) => e.isDirectory() && !SKIP_DIRS.has(e.name))
			.map((e) => e.name)
			.sort();
		return {
			roots: entries.map((name) => path.join(cacheDir, name)),
			plugins: entries,
		};
	}

	const names =
		Array.isArray(opts.plugins) && opts.plugins.length
			? opts.plugins
			: [opts.plugin || DEFAULT_PLUGIN];
	return {
		roots: names.map((name) => path.join(cacheDir, name)),
		plugins: names,
	};
}

// Returns { total, changed: [paths], errors: [messages], plugins, mode, check }.
// Accepts either boolean `check` or options object `{ check, plugin, plugins, allPlugins, mode }`.
function run(pluginsDir = defaultPluginsDir(), optsOrCheck = false) {
	const opts =
		typeof optsOrCheck === "boolean"
			? { check: optsOrCheck }
			: { ...(optsOrCheck || {}) };
	const check = Boolean(opts.check);
	const mode = opts.mode === "auto" ? "auto" : "manual";
	const transform = mode === "auto" ? withoutFlag : withFlag;
	const files = [];
	const errors = [];

	let resolved = { roots: [], plugins: [] };
	try {
		resolved = resolveTargetRoots(path.resolve(pluginsDir), opts);
	} catch (err) {
		errors.push(`${pluginsDir}: ${err.message}`);
	}

	for (const root of resolved.roots) {
		if (!fs.existsSync(root)) continue;
		try {
			collect(root, files);
		} catch (err) {
			errors.push(`${root}: ${err.message}`);
		}
	}

	const changed = [];
	for (const f of files) {
		try {
			const next = transform(fs.readFileSync(f, "utf8"));
			if (next === null) continue;
			if (!check) atomicWrite(f, next);
			changed.push(f);
		} catch (err) {
			errors.push(`${f}: ${err.message}`);
		}
	}

	return {
		total: files.length,
		changed,
		errors,
		plugins: resolved.plugins,
		mode,
		check,
	};
}

function formatPmManual(res) {
	const lines = [];
	for (const err of res.errors) lines.push(`pm-manual error: ${err}`);
	if (res.check) {
		const verb = res.mode === "auto" ? "still have" : "missing";
		for (const f of res.changed) lines.push(`${verb} ${FLAG}: ${f}`);
		lines.push(
			`pm-manual: ${res.changed.length} of ${res.total} files ${verb} the flag`,
		);
	} else {
		lines.push(
			`pm-manual: changed ${res.changed.length} of ${res.total} files (mode=${res.mode})`,
		);
	}
	return lines.join("\n");
}

function runCli(argv = process.argv.slice(2)) {
	const opts = { check: false, json: false, mode: "manual", allPlugins: false };
	let targetDir = "";

	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--check") opts.check = true;
		else if (a === "--auto") opts.mode = "auto";
		else if (a === "--all-plugins") opts.allPlugins = true;
		else if (a === "--json") opts.json = true;
		else if (a === "--plugin" && argv[i + 1]) opts.plugin = argv[++i];
		else if (!a.startsWith("--") && !targetDir) targetDir = a;
	}

	const res = run(targetDir || defaultPluginsDir(), opts);
	if (opts.json) {
		console.log(JSON.stringify(res, null, 2));
	} else {
		console.log(formatPmManual(res));
	}
	if (res.errors.length > 0) process.exitCode = 2;
	else if (opts.check && res.changed.length > 0) process.exitCode = 1;
	else process.exitCode = 0;
	return res;
}

if (require.main === module) {
	runCli();
}

module.exports = {
	FLAG,
	DEFAULT_PLUGIN,
	defaultPluginsDir,
	hasManualFlag,
	withFlag,
	withoutFlag,
	collect,
	run,
	formatPmManual,
	runCli,
};
