// Validate persisted and displayed identifiers. Keep error text independent of user values.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { O_RDONLY, O_RDWR, O_APPEND, O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK } = fs.constants;

class InputError extends Error {}
const MAX_CONFIG_BYTES = 10 * 1024 * 1024;
const MAX_OUTCOMES_BYTES = 25 * 1024 * 1024;
const SAFE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SAFE_MODEL_RE = /^[a-z0-9][a-z0-9._-]*(?:[/:][a-z0-9][a-z0-9._-]*)*$/i;
const SECRET_RE = /(?:sk[-_]|rk_live_|gh[pousr]_|github_pat_|glpat-|npm_|hf_|xox[baprs]-|AIza|A[KS]IA|ya29\.|eyJ[a-z0-9_-]*\.|sb_secret_|whsec_|(?:api[-_]?key|access[-_]?token|password|secret|bearer|token)[:=_ -])[\w.-]{6,}|-----BEGIN |:\/\/|[^\s/]+:[^\s/]*@|[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}|(?:^|[/:])[a-f0-9]{32,}(?:$|[/:])/i;
const POISON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function safeText(value, label) {
	if (typeof value !== "string" || /[\x00-\x1f\x7f]/.test(value) || SECRET_RE.test(value)) {
		throw new InputError("Invalid or sensitive " + label);
	}
	return value;
}

function identifier(value, label, model = false) {
	const text = safeText(value, label).trim();
	const re = model ? SAFE_MODEL_RE : SAFE_ID_RE;
	if (!re.test(text) || text.length > 128 || POISON_KEYS.has(text)) {
		throw new InputError("Invalid " + label + " identifier");
	}
	return text;
}

function resolvePath(value) {
	const file = path.resolve(safeText(value, "file path"));
	safeText(file, "file path");
	if (process.platform === "win32" && (/^\\\\/.test(file) || file.slice(2).includes(":") ||
		/(?:^|\\)(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|\\|$)|[. ](?:\\|$)/i.test(file))) {
		throw new InputError("Unsafe file path");
	}
	return file;
}

function unsafeFile() {
	throw new InputError("Refusing non-regular or symlink file, multiple links or changed identity");
}

function inspect(file) {
	try {
		return fs.lstatSync(file, { bigint: true });
	} catch (err) {
		if (err.code === "ENOENT") return null;
		throw err;
	}
}

function checkParents(file, create) {
	const root = path.parse(file).root;
	let cursor = root;
	for (const part of path.dirname(file).slice(root.length).split(path.sep).filter(Boolean)) {
		cursor = path.join(cursor, part);
		let stat = inspect(cursor);
		if (!stat && !create) return false;
		if (!stat) {
			fs.mkdirSync(cursor, { mode: 0o700 });
			stat = inspect(cursor);
		}
		if (!stat?.isDirectory() || stat.isSymbolicLink()) unsafeFile();
	}
	return true;
}

function checkFile(stat, limit, expected) {
	if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) unsafeFile();
	if (expected && (stat.dev !== expected.dev || stat.ino !== expected.ino)) unsafeFile();
	if (stat.size > limit) throw new InputError("File exceeds size limit");
}

function fileExists(file) {
	return fileOperation(() => {
		const resolved = resolvePath(file);
		return checkParents(resolved, false) && !!inspect(resolved);
	});
}

function fileOperation(action) {
	try {
		return action();
	} catch (err) {
		if (err instanceof InputError) throw err;
		throw new InputError("File access failed or file changed during access");
	}
}

// Never open an existing file with O_CREAT. Check the opened descriptor against
// both directory snapshots before doing any I/O, also where O_NOFOLLOW is absent.
function withFile(file, limit, append, action) {
	return fileOperation(() => {
		if (!checkParents(file, append)) return null;
		const before = inspect(file);
		if (!before && !append) return null;
		if (before) checkFile(before, limit);
		const mode = append ? O_RDWR | O_APPEND | (before ? 0 : O_CREAT | O_EXCL) : O_RDONLY;
		const fd = fs.openSync(file, mode | (O_NOFOLLOW || 0) | (O_NONBLOCK || 0), 0o600);
		try {
			const opened = fs.fstatSync(fd, { bigint: true });
			checkFile(opened, limit, before);
			if (!checkParents(file, false)) unsafeFile();
			checkFile(inspect(file), limit, opened);
			return action(fd, Number(opened.size));
		} finally {
			fs.closeSync(fd);
		}
	});
}

function readText(file, limit = MAX_OUTCOMES_BYTES) {
	return withFile(file, limit, false, (fd, size) => {
		const buf = Buffer.alloc(size);
		let pos = 0;
		while (pos < size) {
			const count = fs.readSync(fd, buf, pos, size - pos, pos);
			if (!count) unsafeFile();
			pos += count;
		}
		return buf.toString("utf8").replace(/^\uFEFF/, "");
	});
}

function appendRecord(file, record) {
	const line = JSON.stringify(record) + "\n";
	withFile(file, MAX_OUTCOMES_BYTES, true, (fd, size) => {
		const last = Buffer.alloc(1);
		if (size && fs.readSync(fd, last, 0, 1, size - 1) !== 1) unsafeFile();
		const bytes = Buffer.from(size && last[0] !== 10 ? "\n" + line : line);
		if (size + bytes.length > MAX_OUTCOMES_BYTES) throw new InputError("Outcomes file exceeds size limit");
		if (fs.writeSync(fd, bytes) !== bytes.length) throw new InputError("Incomplete outcomes write");
	});
}

function sanitizeJsonObject(value) {
	if (Array.isArray(value)) return value.map(sanitizeJsonObject);
	if (value && typeof value === "object") {
		const out = Object.create(null);
		for (const key of Object.keys(value)) {
			if (POISON_KEYS.has(key)) {
				throw new InputError("Rejected unsafe key in JSON input");
			}
			out[key] = sanitizeJsonObject(value[key]);
		}
		return out;
	}
	return value;
}

function readJsonFile(filePath, label) {
	const raw = readText(filePath, MAX_CONFIG_BYTES);
	if (raw === null) throw new InputError(label + " not found");
	try {
		return sanitizeJsonObject(JSON.parse(raw));
	} catch (err) {
		if (err instanceof InputError) throw err;
		throw new InputError(label + " invalid JSON");
	}
}

function parseTimestampMs(value, label) {
	if (value == null || value === "") return null;
	if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value);
	if (typeof value === "string" && /^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?)?$/i.test(value)) {
		value = Date.parse(value);
	}
	if (!Number.isSafeInteger(value) || value < 0 || value > 8640000000000000) {
		throw new InputError("Invalid " + label + " timestamp");
	}
	return value;
}

function parseFiniteNumber(value, label, { min = 0, max = Infinity, integer = false } = {}) {
	if (value == null || value === "") return null;
	if (typeof value === "string" && /^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) value = Number(value);
	if (!Number.isFinite(value) || (integer && !Number.isSafeInteger(value)) || value < min || value > max) {
		throw new InputError("Invalid numeric " + label);
	}
	return value;
}

function hashProjectIdentifier(projectDir, projectId) {
	const raw = projectId ? safeText(projectId, "project identifier").trim() : projectDir ? resolvePath(projectDir) : "";
	if (!raw) return null;
	return crypto.createHash("sha256").update(raw.toLowerCase()).digest("hex").slice(0, 12);
}

module.exports = {
	InputError, identifier, safeText, resolvePath, fileExists, readText, appendRecord, readJsonFile,
	sanitizeJsonObject, parseFiniteNumber, parseTimestampMs, hashProjectIdentifier,
};
