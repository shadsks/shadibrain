const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_BUDGET_CHARS = 4000;
const DEFAULT_MAX_ITEMS = 25;
const MAX_VAULT_FILES = 500;
const MAX_VAULT_FILE_BYTES = 256 * 1024;
const SQL_SCAN_LIMIT = 200;
const MAX_DUPLICATE_REFS = 10;
const MAX_OMISSION_ITEMS = 50;
const MAX_EXPAND_POINTERS = 50;

const SOURCE_ORDER = {
	"unified-ledger": 1,
	"unified-memory": 2,
	"legacy-episodic": 3,
	"legacy-memory": 4,
	"unified-symbols": 5,
	"legacy-symbols": 6,
	vault: 7,
};

const VALID_SOURCES = new Set(["memory", "episodic", "symbols", "unified", "vault"]);

const EMAIL_ALLOW_DOMAINS = new Set([
	"example.com",
	"example.org",
	"example.net",
	"anthropic.com",
	"localhost",
	"users.noreply.github.com",
]);

const SECRET_RULES = [
	{ re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, to: "[REDACTED]" },
	{ re: /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, to: "[REDACTED]" },
	{ re: /\b(?:gh[pousr]_|github_pat_)\w{20,}/g, to: "[REDACTED]" },
	{ re: /\bm0-[\w-]{20,}/g, to: "[REDACTED]" },
	{ re: /\bsk-[\w-]{16,}/g, to: "[REDACTED]" },
	{ re: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/g, to: "[REDACTED]" },
	{ re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, to: "[REDACTED]" },
	{ re: /\bxox[abprs]-[\w-]{10,}/g, to: "[REDACTED]" },
	{ re: /\bAIza[\w-]{30,}/g, to: "[REDACTED]" },
	{ re: /\bya29\.[\w-]{20,}/g, to: "[REDACTED]" },
	{ re: /\b(?:npm_[A-Za-z0-9]{30,}|hf_[A-Za-z0-9]{30,}|glpat-[\w-]{20,})/g, to: "[REDACTED]" },
	{ re: /\bBearer\s+[\w.~+/=-]{16,}/gi, to: "Bearer [REDACTED]" },
	{ re: /(:\/\/[^/\s:@]+:)[^/\s@]+(@)/g, to: "$1[REDACTED]$2" },
	{
		re: /\b([\w-]{0,40}(?:password|passwd|passphrase|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|auth(?:orization)?))(\s*[=:]\s*)(?!\[REDACTED\]|Bearer\s+\[REDACTED\]|process\.env|os\.environ|\$\{?)["']?[^\s"',;]{4,}/gi,
		to: "$1$2[REDACTED]",
	},
	{
		re: /(?<![\w.+%-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g,
		to: (m) => (EMAIL_ALLOW_DOMAINS.has(m.slice(m.lastIndexOf("@") + 1).toLowerCase()) ? m : "[REDACTED]"),
	},
];

const SECRET_FILENAME_RE =
	/(?:^\.env(?:\.|$)|\.pem$|\.key$|\.p12$|\.pfx$|^id_(?:rsa|ed25519)|secret|credential)/i;

const SECRET_KEY_RE =
	/(?:^|[^\w]|_)(?:password|passwd|passphrase|pwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)(?:$|[^\w]|_)|(?:^|[^\w]|_)(?:token|auth(?:orization)?)(?:$|[:/\\])/i;

function redactText(input, counter) {
	let text = String(input == null ? "" : input);
	for (const rule of SECRET_RULES) {
		const next = text.replace(rule.re, rule.to);
		if (next !== text && counter) counter.redactions += 1;
		text = next;
	}
	return text;
}

function canonicalContent(text) {
	return String(text || "").replace(/\r\n/g, "\n");
}

function sha256Hex(text) {
	return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function normPath(p) {
	const raw = String(p || "").replace(/\\/g, "/").replace(/\/+/g, "/");
	if (raw === "/" || /^[A-Za-z]:\/$/.test(raw)) return raw;
	return raw.replace(/\/$/, "");
}

function publicPath(value) {
	const normalized = normPath(value);
	return redactText(normalized) === normalized ? normalized : "[REDACTED]";
}

function escapeLike(str) {
	return String(str || "").replace(/[!%_]/g, "!$&");
}

function escapeFtsPhrase(str) {
	return `"${String(str || "").replace(/"/g, '""')}"`;
}

function tokenizeQuery(query) {
	const matches = String(query || "").trim().match(/[A-Za-z0-9_.-]+/g) || [];
	const seen = new Set();
	const tokens = [];
	for (const m of matches) {
		const t = m.toLowerCase();
		if (t.length < 2 && matches.length > 1) continue;
		if (!seen.has(t)) {
			seen.add(t);
			tokens.push(t);
		}
		if (tokens.length >= 12) break;
	}
	return tokens;
}

function buildFtsOrExpr(tokens) {
	return tokens.map((t) => escapeFtsPhrase(t)).join(" OR ");
}

function scoreText(text, tokens) {
	if (!tokens.length) return 10;
	const lower = String(text || "").toLowerCase();
	let hits = 0;
	for (const t of tokens) {
		if (lower.includes(t)) hits += 1;
	}
	return hits * 25;
}

function isSafeProjectName(name) {
	return (
		typeof name === "string" &&
		!name.includes("\0") &&
		!name.includes("..") &&
		/^[A-Za-z0-9._-]{1,128}$/.test(name)
	);
}

function hasTraversalSegment(rawPath) {
	const text = String(rawPath || "");
	if (text.includes("\0")) return true;
	return text.replace(/^[A-Za-z]:/, "").replace(/\\/g, "/").split("/").includes("..");
}

function getPathStyle(rawPath) {
	const text = String(rawPath || "");
	if (/^[A-Za-z]:[\\/]/.test(text)) return "win";
	if (/^(?:\/\/|\\\\)/.test(text)) return "unc";
	if (text.startsWith("/")) return "posix";
	return "relative";
}

function resolveRealWithAncestors(absPath) {
	let cur = absPath;
	const tail = [];
	for (;;) {
		let exists = false;
		try {
			fs.lstatSync(cur);
			exists = true;
		} catch (error) {
			if (error.code !== "ENOENT") return null;
		}
		if (exists) {
			try {
				const real = fs.realpathSync(cur);
				return tail.length ? path.join(real, ...tail.reverse()) : real;
			} catch {
				return null;
			}
		}
		const parent = path.dirname(cur);
		if (parent === cur) return absPath;
		tail.push(path.basename(cur));
		cur = parent;
	}
}

function canonicalizeAbsolute(rawPath) {
	const text = String(rawPath || "");
	if (!text || hasTraversalSegment(text)) return null;
	const style = getPathStyle(text);
	if (style === "relative") return null;
	if (style === "win") {
		const resolved = path.win32.resolve(text);
		const real = process.platform === "win32" ? resolveRealWithAncestors(resolved) : resolved;
		if (!real) return null;
		const norm = normPath(real).toLowerCase();
		return { style: "win", drive: norm.slice(0, 2), norm, real };
	}
	if (style === "posix") {
		const resolved = path.posix.resolve(text);
		const real = process.platform !== "win32" ? resolveRealWithAncestors(resolved) : resolved;
		if (!real) return null;
		return { style: "posix", drive: "", norm: real === "/" ? real : real.replace(/\/$/, ""), real };
	}
	const resolved = path.win32.normalize(text);
	const real = process.platform === "win32" ? resolveRealWithAncestors(resolved) : resolved;
	return real ? { style: "unc", drive: "", norm: normPath(real).toLowerCase(), real } : null;
}

function canonicalizeRoot(projectRoot) {
	const text = String(projectRoot || "").trim();
	if (!text || text.includes("\0")) return null;
	return canonicalizeAbsolute(getPathStyle(text) === "relative" ? path.resolve(text) : text);
}

function isContainedInRoot(targetCanon, rootCanon) {
	if (!targetCanon || !rootCanon) return false;
	if (targetCanon.style !== rootCanon.style || targetCanon.drive !== rootCanon.drive) return false;
	if (targetCanon.norm === rootCanon.norm) return true;
	const prefix = rootCanon.norm.endsWith("/") ? rootCanon.norm : `${rootCanon.norm}/`;
	return targetCanon.norm.startsWith(prefix);
}

function matchesProjectPath(filePath, project, projectRoot) {
	if (!filePath || hasTraversalSegment(filePath)) return false;
	if (projectRoot) {
		const rootCanon = typeof projectRoot === "object" ? projectRoot : canonicalizeRoot(projectRoot);
		const fileCanon = canonicalizeAbsolute(filePath);
		return isContainedInRoot(fileCanon, rootCanon);
	}
	const style = getPathStyle(filePath);
	const foldCase = style === "win" || style === "unc" || (style === "relative" && process.platform === "win32");
	const norm = foldCase ? normPath(filePath).toLowerCase() : String(filePath);
	if (!norm) return false;
	const name = foldCase ? String(project || "").toLowerCase() : project;
	const parts = norm.split("/").filter(Boolean);
	return parts.includes(name) || parts.at(-1) === name + ".md";
}

function isSafeRelativePathUnderRoot(relPath, projectRoot) {
	const text = String(relPath || "").trim();
	if (!text || hasTraversalSegment(text)) return false;
	if (getPathStyle(text) !== "relative" || /^[A-Za-z]:/.test(text)) return false;
	if (!projectRoot) return true;
	const rootCanon = typeof projectRoot === "object" ? projectRoot : canonicalizeRoot(projectRoot);
	if (!rootCanon) return false;
	const pathApi = rootCanon.style === "posix" ? path.posix : path.win32;
	const joined = pathApi.resolve(rootCanon.real || String(projectRoot), text);
	return isContainedInRoot(canonicalizeAbsolute(joined), rootCanon);
}

// Bare tags can be topics. Only explicit markers can contradict a project.
function scopeMarkersAgree(text, project) {
	const raw = text.trim().toLowerCase();
	if (hasTraversalSegment(raw)) return false;
	for (const match of raw.matchAll(/(?:^|[^\w.-])project\s*[:=]\s*([\w.-]*)/g)) {
		if (match[1] !== project) return false;
	}
	let rest = raw;
	while (rest) {
		const marker = rest.match(/^(?:\[([\w.-]+)\]|project\s*[:=]\s*([\w.-]+)[:/\\]?|([\w.-]+)[:/\\])/);
		if (!marker) break;
		if ((marker[1] || marker[2] || marker[3]) !== project) return false;
		// Compact keys like alpha:token:v1 have a payload namespace after the project.
		if (!marker[1] && !/^(?:\s|\[|project\s*[:=])/u.test(rest.slice(marker[0].length))) break;
		rest = rest.slice(marker[0].length).trimStart();
	}
	return true;
}

function isSensitiveMemoryKey(key) {
	const text = String(key || "").trim();
	if (SECRET_KEY_RE.test(text)) return true;
	return getPathStyle(text) !== "relative" && SECRET_FILENAME_RE.test(path.basename(normPath(text)));
}

function matchesProjectPrefix(text, project) {
	const raw = text.trim().toLowerCase();
	return raw === project || raw.startsWith(project + ":") || raw.startsWith(project + "/") ||
		raw.startsWith("[" + project + "]") || raw.match(/^project:([\w.-]+)(?=$|[\s,;/:\]])/)?.[1] === project;
}

function matchesMemoryRowScope(row, project, projectRoot) {
	const name = project.toLowerCase();
	const key = String(row.key || "");
	const tags = String(row.tags || "").toLowerCase();
	const tokens = tags.split(/[\s,;]+/).filter(Boolean);
	if (hasTraversalSegment(key) || !tokens.every((tag) => scopeMarkersAgree(tag, name))) return false;
	if (getPathStyle(key) !== "relative") return matchesProjectPath(key, project, projectRoot);
	if (!scopeMarkersAgree(key, name)) return false;
	return matchesProjectPrefix(key, name) || tokens.some((tag) => tag === name || tag === "project:" + name);
}

function matchesLedgerRowScope(row, project) {
	const name = project.toLowerCase();
	const fields = [row.id, row.route, row.title].map((field) => String(field || ""));
	return fields.every((field) => scopeMarkersAgree(field, name)) &&
		fields.some((field) => matchesProjectPrefix(field, name));
}

module.exports = {
	DEFAULT_BUDGET_CHARS,
	DEFAULT_MAX_ITEMS,
	MAX_VAULT_FILES,
	MAX_VAULT_FILE_BYTES,
	SQL_SCAN_LIMIT,
	MAX_DUPLICATE_REFS,
	MAX_OMISSION_ITEMS,
	MAX_EXPAND_POINTERS,
	SOURCE_ORDER,
	VALID_SOURCES,
	SECRET_FILENAME_RE,
	redactText,
	canonicalContent,
	sha256Hex,
	normPath,
	publicPath,
	escapeLike,
	escapeFtsPhrase,
	tokenizeQuery,
	buildFtsOrExpr,
	scoreText,
	isSafeProjectName,
	hasTraversalSegment,
	canonicalizeRoot,
	matchesProjectPath,
	isSafeRelativePathUnderRoot,
	matchesMemoryRowScope,
	matchesLedgerRowScope,
	isSensitiveMemoryKey,
};
