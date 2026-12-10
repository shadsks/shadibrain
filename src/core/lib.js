// shadibrain core primitives (Node stdlib only): atomic writes, O_EXCL lockfiles,
// cross-platform project detection, and 15-pattern DLP secret redaction.
const fs = require("fs");
const path = require("path");
const { loadConfig } = require("./config");

const LOCK_STALE_MS = 5000;
const LOCK_WAIT_MS = 10000;

function vaultDir(cfg) {
	const resolved = cfg || loadConfig();
	return resolved.memory.vaultDir || "";
}

function dateOf(d = new Date()) {
	const p = (n) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function cleanName(name) {
	const clean = String(name).replace(/[\\/:*?"<>|]/g, "_");
	return /^\.+$/.test(clean) || !clean ? "root" : clean;
}

function projectName(cwd) {
	const start = path.resolve(cwd || process.cwd());
	let dir = start;
	for (let d = start; ; d = path.dirname(d)) {
		if (fs.existsSync(path.join(d, ".git"))) {
			dir = d;
			break;
		}
		if (path.dirname(d) === d) break;
	}
	return cleanName(path.basename(dir));
}

function sleep(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withLock(file, fn) {
	const lock = `${file}.lock`;
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const t0 = Date.now();
	for (;;) {
		try {
			fs.closeSync(fs.openSync(lock, "wx"));
			break;
		} catch (e) {
			if (!["EEXIST", "EPERM", "EACCES"].includes(e.code)) throw e;
			try {
				if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS)
					fs.unlinkSync(lock);
			} catch {
				// Lock released by previous holder
			}
			if (Date.now() - t0 > LOCK_WAIT_MS)
				throw new Error(`lock timeout: ${lock}`);
			sleep(10 + Math.random() * 20);
		}
	}
	try {
		return fn();
	} finally {
		try {
			fs.unlinkSync(lock);
		} catch {
			// Lock already removed
		}
	}
}

function atomicWrite(file, text) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	fs.writeFileSync(tmp, text);
	try {
		fs.renameSync(tmp, file);
	} catch (e) {
		try {
			fs.unlinkSync(tmp);
		} catch {
			// Ignore cleanup failure
		}
		throw e;
	}
}

// 15 DLP secret shapes, ordered specific-first, generic-last.
const EMAIL_ALLOW_DOMAINS = new Set([
	"example.com",
	"example.org",
	"example.net",
	"anthropic.com",
	"localhost",
	"users.noreply.github.com",
]);

const EMAIL_RE =
	/(?<![\w.+%-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;

const SECRET_RULES = [
	{
		id: "private-key",
		re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
		to: "[REDACTED]",
	},
	{ id: "jwt", re: /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, to: "[REDACTED]" },
	{
		id: "github-token",
		re: /\b(?:gh[pousr]_|github_pat_)\w{20,}/g,
		to: "[REDACTED]",
	},
	{ id: "mem0-token", re: /\bm0-[\w-]{20,}/g, to: "[REDACTED]" },
	{ id: "sk-api-key", re: /\bsk-[\w-]{16,}/g, to: "[REDACTED]" },
	{
		id: "stripe-key",
		re: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/g,
		to: "[REDACTED]",
	},
	{
		id: "aws-access-key",
		re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
		to: "[REDACTED]",
	},
	{ id: "slack-token", re: /\bxox[abprs]-[\w-]{10,}/g, to: "[REDACTED]" },
	{ id: "google-api-key", re: /\bAIza[\w-]{30,}/g, to: "[REDACTED]" },
	{ id: "google-oauth", re: /\bya29\.[\w-]{20,}/g, to: "[REDACTED]" },
	{
		id: "pkg-registry-token",
		re: /\b(?:npm_[A-Za-z0-9]{30,}|hf_[A-Za-z0-9]{30,}|glpat-[\w-]{20,})/g,
		to: "[REDACTED]",
	},
	{
		id: "bearer-token",
		re: /\bBearer\s+[\w.~+/=-]{16,}/gi,
		to: "Bearer [REDACTED]",
	},
	{
		id: "url-credentials",
		re: /(:\/\/[^/\s:@]+:)[^/\s@]+(@)/g,
		to: "$1[REDACTED]$2",
	},
	{
		id: "generic-secret-assign",
		re: /\b([\w-]{0,40}(?:password|passwd|passphrase|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|auth(?:orization)?))(\s*[=:]\s*)(?!\[REDACTED\]|Bearer\s+\[REDACTED\]|process\.env|os\.environ|\$\{?)["']?[^\s"',;]{4,}/gi,
		to: "$1$2[REDACTED]",
	},
	{
		id: "personal-email",
		re: EMAIL_RE,
		to: (m) =>
			EMAIL_ALLOW_DOMAINS.has(m.slice(m.lastIndexOf("@") + 1).toLowerCase())
				? m
				: "[REDACTED]",
	},
];

const SECRET_PATTERNS = SECRET_RULES.map((r) => [r.re, r.to]);

function redact(text) {
	return SECRET_RULES.reduce(
		(s, r) => s.replace(r.re, r.to),
		String(text || ""),
	);
}

// Detect secrets without mutating text (excludes email rule for source-code write blocking).
function detectSecrets(text, opts = {}) {
	const input = String(text || "");
	const includeEmail = Boolean(opts.includeEmail);
	const hits = [];
	for (const rule of SECRET_RULES) {
		if (!includeEmail && rule.id === "personal-email") continue;
		rule.re.lastIndex = 0;
		const m = rule.re.exec(input);
		if (m) {
			if (rule.id === "personal-email") {
				const domain = m[0].slice(m[0].lastIndexOf("@") + 1).toLowerCase();
				if (EMAIL_ALLOW_DOMAINS.has(domain)) continue;
			}
			hits.push({ id: rule.id, index: m.index });
		}
	}
	return hits;
}

function readStdinSync() {
	if (process.stdin.isTTY) return "";
	try {
		return fs.readFileSync(0, "utf8");
	} catch {
		return "";
	}
}

function readStdinAsync(timeoutMs = 1500) {
	return new Promise((resolve) => {
		let raw = "";
		let done = false;
		const finish = () => {
			if (done) return;
			done = true;
			process.stdin.destroy();
			resolve(raw);
		};
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk) => {
			raw += chunk;
		});
		process.stdin.on("end", finish);
		process.stdin.on("error", finish);
		setTimeout(finish, timeoutMs).unref();
	});
}

module.exports = {
	vaultDir,
	dateOf,
	cleanName,
	projectName,
	withLock,
	atomicWrite,
	redact,
	detectSecrets,
	SECRET_RULES,
	SECRET_PATTERNS,
	readStdinSync,
	readStdinAsync,
};
