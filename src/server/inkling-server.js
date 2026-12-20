#!/usr/bin/env node
// ShadiBrain optional lightweight zero-dependency local HTTP status and job-queue server.
// Pure Node.js built-ins only (http, fs, path, crypto, os).

"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { shadibrainHome } = require("../core/config");

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 18931;
const MAX_BODY_BYTES = 64 * 1024;
const LOCK_STALE_MS = 30 * 1000;
const LOG_ROTATE_BYTES = 5 * 1024 * 1024;
const KEY_BYTES = 32;

const VALID_STATUSES = new Set([
	"pending",
	"running",
	"done",
	"failed",
	"skipped",
	"cancelled",
]);

const ALLOWED_TRANSITIONS = {
	pending: new Set(["running", "cancelled", "skipped"]),
	running: new Set(["done", "failed", "cancelled", "pending"]),
	done: new Set([]),
	failed: new Set(["pending"]),
	skipped: new Set(["pending"]),
	cancelled: new Set(["pending"]),
};

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

function assertLoopbackHost(host) {
	const value = String(host || "").trim().toLowerCase();
	if (!LOOPBACK_HOSTS.has(value)) {
		throw new Error(
			`inkling-server binds strictly to loopback (127.0.0.1); refused host "${host}"`,
		);
	}
	return value === "localhost" ? DEFAULT_HOST : value;
}

function verifyBearer(authHeader, expectedToken) {
	if (!expectedToken) return true;
	if (typeof authHeader !== "string") return false;
	const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
	if (!match) return false;
	const givenHash = crypto.createHash("sha256").update(match[1], "utf8").digest();
	const expectedHash = crypto
		.createHash("sha256")
		.update(String(expectedToken), "utf8")
		.digest();
	return crypto.timingSafeEqual(givenHash, expectedHash);
}

function resolveBearerToken(options = {}) {
	if (typeof options.token === "string" && options.token.trim()) {
		return options.token.trim();
	}
	if (options.tokenFile) {
		return readOrCreateKey(path.resolve(options.tokenFile));
	}
	if (options.requireAuth) {
		return readOrCreateKey(path.join(defaultStateDir(), "api-key"));
	}
	const envTok = (process.env.SHADIBRAIN_INKLING_TOKEN || "").trim();
	return envTok || "";
}

function defaultStateDir() {
	return path.join(shadibrainHome(), "runtime", "inkling-state");
}

function defaultStorePath() {
	return path.join(defaultStateDir(), "jobs.json");
}

// ---- Operational helpers (key, lock, log rotation) ----

function restrictToUser(filePath) {
	if (process.platform === "win32") {
		try {
			execFileSync(
				"icacls",
				[filePath, "/inheritance:r", "/grant:r", `${os.userInfo().username}:F`],
				{ windowsHide: true, stdio: "ignore" },
			);
		} catch (err) {
			if (err && err.code !== "ENOENT") {
				// Best-effort ACL tightening on Windows
			}
		}
		return;
	}
	try {
		fs.chmodSync(filePath, 0o600);
	} catch (err) {
		if (err && err.code !== "ENOENT") {
			// Best-effort chmod on POSIX
		}
	}
}

function readOrCreateKey(keyPath = path.join(defaultStateDir(), "api-key")) {
	try {
		const existing = fs.readFileSync(keyPath, "utf8").trim();
		if (existing) return existing;
	} catch (err) {
		if (err.code !== "ENOENT") throw err;
	}
	fs.mkdirSync(path.dirname(keyPath), { recursive: true });
	const tmp = `${keyPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
	fs.writeFileSync(tmp, `${crypto.randomBytes(KEY_BYTES).toString("hex")}\n`, {
		flag: "wx",
		mode: 0o600,
	});
	try {
		restrictToUser(tmp);
		fs.linkSync(tmp, keyPath);
	} catch (err) {
		if (err.code !== "EEXIST") throw err;
	} finally {
		fs.rmSync(tmp, { force: true });
	}
	return fs.readFileSync(keyPath, "utf8").trim();
}

function isLockStale(lockMtimeMs, nowMs = Date.now()) {
	return nowMs - lockMtimeMs > LOCK_STALE_MS;
}

function tryCreateLock(lockPath) {
	try {
		fs.mkdirSync(path.dirname(lockPath), { recursive: true });
		fs.writeFileSync(lockPath, String(process.pid), { flag: "wx" });
		return true;
	} catch (err) {
		if (err.code === "EEXIST") return false;
		throw err;
	}
}

function takeLock(lockPath) {
	if (tryCreateLock(lockPath)) return true;
	let seen;
	try {
		seen = fs.statSync(lockPath).mtimeMs;
	} catch (err) {
		if (err.code === "ENOENT") return false;
		throw err;
	}
	if (!isLockStale(seen, Date.now())) return false;
	const aside = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
	try {
		fs.renameSync(lockPath, aside);
	} catch (err) {
		if (err.code === "ENOENT" || err.code === "EPERM" || err.code === "EBUSY") {
			return false;
		}
		throw err;
	}
	if (fs.statSync(aside).mtimeMs !== seen) {
		try {
			fs.linkSync(aside, lockPath);
		} catch (err) {
			if (err && err.code !== "EEXIST") throw err;
		}
		fs.rmSync(aside, { force: true });
		return false;
	}
	fs.rmSync(aside, { force: true });
	return tryCreateLock(lockPath);
}

function releaseLock(lockPath) {
	fs.rmSync(lockPath, { force: true });
}

function rotateLog(logPath, maxBytes = LOG_ROTATE_BYTES) {
	let size;
	try {
		size = fs.statSync(logPath).size;
	} catch (err) {
		if (err.code === "ENOENT") return false;
		throw err;
	}
	if (size < maxBytes) return false;
	fs.copyFileSync(logPath, `${logPath}.1`);
	fs.truncateSync(logPath, 0);
	return true;
}

// ---- Atomic JSON job queue store ----

function loadStore(storePath) {
	try {
		const raw = fs.readFileSync(storePath, "utf8");
		const parsed = JSON.parse(raw);
		if (parsed && Array.isArray(parsed.jobs)) {
			return {
				nextId: Number.isInteger(parsed.nextId) && parsed.nextId > 0 ? parsed.nextId : parsed.jobs.length + 1,
				jobs: parsed.jobs,
			};
		}
	} catch (err) {
		if (err && err.code !== "ENOENT") {
			return { nextId: 1, jobs: [] };
		}
	}
	return { nextId: 1, jobs: [] };
}

function saveStore(storePath, state) {
	fs.mkdirSync(path.dirname(storePath), { recursive: true });
	const tmp = `${storePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
	fs.renameSync(tmp, storePath);
}

function enqueueJob(storePath, input) {
	const kind = String((input && input.kind) || "")
		.trim()
		.replace(/[^a-zA-Z0-9._-]/g, "-")
		.slice(0, 48);
	if (!kind) {
		const err = new Error("Job 'kind' is required");
		err.statusCode = 400;
		throw err;
	}
	const prioRaw = input && input.priority !== undefined ? Number(input.priority) : 50;
	const priority = Number.isFinite(prioRaw) ? Math.max(0, Math.min(100, Math.round(prioRaw))) : 50;
	const now = new Date().toISOString();
	const state = loadStore(storePath);
	const job = {
		id: state.nextId++,
		kind,
		title: String((input && input.title) || "").trim().slice(0, 140),
		priority,
		payload: input && typeof input.payload === "object" && input.payload !== null ? input.payload : {},
		status: "pending",
		result: "",
		createdAt: now,
		updatedAt: now,
	};
	state.jobs.push(job);
	saveStore(storePath, state);
	return job;
}

function listJobs(storePath, { status = "", limit = 50 } = {}) {
	const state = loadStore(storePath);
	const cap = Math.max(1, Math.min(200, Number(limit) || 50));
	let items = state.jobs.slice();
	if (status) {
		items = items.filter((j) => j.status === status);
	}
	items.sort((a, b) => a.priority - b.priority || a.id - b.id);
	return items.slice(0, cap);
}

function getJob(storePath, id) {
	const numId = Number(id);
	if (!Number.isInteger(numId) || numId <= 0) return null;
	const state = loadStore(storePath);
	return state.jobs.find((j) => j.id === numId) || null;
}

function updateJob(storePath, id, patch) {
	const numId = Number(id);
	if (!Number.isInteger(numId) || numId <= 0) return null;
	const state = loadStore(storePath);
	const job = state.jobs.find((j) => j.id === numId);
	if (!job) return null;

	if (patch && patch.status !== undefined) {
		const nextStatus = String(patch.status);
		if (!VALID_STATUSES.has(nextStatus)) {
			const err = new Error(`Invalid status: ${nextStatus}`);
			err.statusCode = 400;
			throw err;
		}
		if (nextStatus !== job.status) {
			const allowed = ALLOWED_TRANSITIONS[job.status] || new Set();
			if (!allowed.has(nextStatus)) {
				const err = new Error(`Transition not allowed: ${job.status} -> ${nextStatus}`);
				err.statusCode = 409;
				throw err;
			}
			job.status = nextStatus;
		}
	}
	if (patch && patch.result !== undefined) {
		job.result = String(patch.result).slice(0, 600);
	}
	job.updatedAt = new Date().toISOString();
	saveStore(storePath, state);
	return job;
}

function deleteJob(storePath, id) {
	const numId = Number(id);
	if (!Number.isInteger(numId) || numId <= 0) return false;
	const state = loadStore(storePath);
	const idx = state.jobs.findIndex((j) => j.id === numId);
	if (idx === -1) return false;
	state.jobs.splice(idx, 1);
	saveStore(storePath, state);
	return true;
}

function queueCounts(storePath) {
	const counts = {};
	for (const st of VALID_STATUSES) counts[st] = 0;
	const state = loadStore(storePath);
	for (const j of state.jobs) {
		counts[j.status] = (counts[j.status] || 0) + 1;
	}
	return { counts, totalJobs: state.jobs.length };
}

// ---- HTTP Server ----

function readJsonBody(req) {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks = [];
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > MAX_BODY_BYTES) {
				const err = new Error("Request body exceeds 64 KB limit");
				err.statusCode = 413;
				req.destroy();
				reject(err);
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8").trim();
			if (!raw) {
				resolve({});
				return;
			}
			try {
				const parsed = JSON.parse(raw);
				if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
					const err = new Error("JSON body must be an object");
					err.statusCode = 400;
					reject(err);
					return;
				}
				resolve(parsed);
			} catch {
				const err = new Error("Invalid JSON body");
				err.statusCode = 400;
				reject(err);
			}
		});
		req.on("error", reject);
	});
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
	const body = `${JSON.stringify(payload)}\n`;
	res.writeHead(statusCode, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": Buffer.byteLength(body),
		"X-Content-Type-Options": "nosniff",
		"Cache-Control": "no-store",
		...extraHeaders,
	});
	res.end(body);
}

function createInklingServer(options = {}) {
	const storePath = path.resolve(options.storePath || defaultStorePath());
	const host = assertLoopbackHost(options.host || DEFAULT_HOST);
	const bearerToken = resolveBearerToken(options);
	const authRequired = Boolean(bearerToken);
	const authHealth = Boolean(options.authHealth);
	const startedAt = Date.now();

	const server = http.createServer(async (req, res) => {
		try {
			const url = new URL(req.url || "/", `http://${DEFAULT_HOST}`);
			const pathname = url.pathname;
			const method = (req.method || "GET").toUpperCase();

			if (method === "GET" && pathname === "/health") {
				if (authRequired && authHealth && !verifyBearer(req.headers.authorization, bearerToken)) {
					return sendJson(
						res,
						401,
						{ error: "Unauthorized" },
						{ "WWW-Authenticate": 'Bearer realm="shadibrain-inkling"' },
					);
				}
				const payload = {
					ok: true,
					service: "shadibrain-inkling",
					uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
					authRequired,
				};
				if (!authRequired) {
					payload.queueDepth = queueCounts(storePath).counts.pending;
				}
				return sendJson(res, 200, payload);
			}

			if (authRequired && !verifyBearer(req.headers.authorization, bearerToken)) {
				return sendJson(
					res,
					401,
					{ error: "Unauthorized" },
					{ "WWW-Authenticate": 'Bearer realm="shadibrain-inkling"' },
				);
			}

			if (method === "GET" && pathname === "/status") {
				const { counts, totalJobs } = queueCounts(storePath);
				const addr = server.address();
				return sendJson(res, 200, {
					ok: true,
					service: "shadibrain-inkling",
					host,
					port: addr && typeof addr === "object" ? addr.port : options.port || DEFAULT_PORT,
					authRequired,
					uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
					counts,
					totalJobs,
				});
			}

			if (method === "GET" && pathname === "/jobs") {
				const status = url.searchParams.get("status") || "";
				const limit = url.searchParams.get("limit") || "50";
				return sendJson(res, 200, { jobs: listJobs(storePath, { status, limit }) });
			}

			if (method === "POST" && pathname === "/jobs") {
				const body = await readJsonBody(req);
				const job = enqueueJob(storePath, body);
				return sendJson(res, 201, { job });
			}

			const jobMatch = /^\/jobs\/(\d+)$/.exec(pathname);
			if (jobMatch) {
				const id = Number(jobMatch[1]);
				if (method === "GET") {
					const job = getJob(storePath, id);
					if (!job) return sendJson(res, 404, { error: "Job not found" });
					return sendJson(res, 200, { job });
				}
				if (method === "PATCH") {
					const body = await readJsonBody(req);
					const job = updateJob(storePath, id, body);
					if (!job) return sendJson(res, 404, { error: "Job not found" });
					return sendJson(res, 200, { job });
				}
				if (method === "DELETE") {
					const removed = deleteJob(storePath, id);
					if (!removed) return sendJson(res, 404, { error: "Job not found" });
					return sendJson(res, 200, { deleted: true, id });
				}
			}

			return sendJson(res, 404, { error: "Not found" });
		} catch (err) {
			const code = Number.isInteger(err && err.statusCode) ? err.statusCode : 500;
			return sendJson(res, code, { error: (err && err.message) || "Internal server error" });
		}
	});

	return server;
}

function startServer(options = {}) {
	const host = assertLoopbackHost(options.host || DEFAULT_HOST);
	const port = options.port !== undefined ? Number(options.port) : DEFAULT_PORT;
	const bearerToken = resolveBearerToken(options);
	const server = createInklingServer({ ...options, host, port, token: bearerToken });
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, host, () => {
			const addr = server.address();
			resolve({
				server,
				host,
				port: addr && typeof addr === "object" ? addr.port : port,
				authRequired: Boolean(bearerToken),
				close: () => new Promise((res) => server.close(() => res())),
			});
		});
	});
}

if (require.main === module) {
	const args = process.argv.slice(2);
	const getArg = (flag, fallback) => {
		const idx = args.indexOf(flag);
		return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
	};
	const host = getArg("--host", DEFAULT_HOST);
	const port = Number(getArg("--port", process.env.SHADIBRAIN_INKLING_PORT || DEFAULT_PORT));
	const storePath = getArg("--store", defaultStorePath());
	const tokenFile = getArg("--token-file", "");
	const requireAuth = args.includes("--require-auth");
	startServer({ host, port, storePath, tokenFile: tokenFile || undefined, requireAuth })
		.then((handle) => {
			process.stdout.write(
				`${JSON.stringify({ listening: true, host: handle.host, port: handle.port, authRequired: handle.authRequired })}\n`,
			);
			const shutdown = () => handle.close().then(() => process.exit(0));
			process.once("SIGINT", shutdown);
			process.once("SIGTERM", shutdown);
		})
		.catch((err) => {
			process.stderr.write(`inkling-server failed: ${err.message}\n`);
			process.exit(1);
		});
}

module.exports = {
	DEFAULT_HOST,
	DEFAULT_PORT,
	LOCK_STALE_MS,
	VALID_STATUSES,
	ALLOWED_TRANSITIONS,
	assertLoopbackHost,
	verifyBearer,
	resolveBearerToken,
	readOrCreateKey,
	isLockStale,
	takeLock,
	releaseLock,
	rotateLog,
	loadStore,
	saveStore,
	enqueueJob,
	listJobs,
	getJob,
	updateJob,
	deleteJob,
	queueCounts,
	createInklingServer,
	startServer,
};
