const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const server = require("../src/server/inkling-server");

function tmpDir() {
	return fs.mkdtempSync(path.join(os.tmpdir(), "shadibrain-inkling-test-"));
}

function httpRequest({ port, method = "GET", reqPath = "/", headers = {}, body = null }) {
	return new Promise((resolve, reject) => {
		const raw =
			body === null
				? null
				: typeof body === "string"
					? body
					: JSON.stringify(body);
		const reqHeaders = { ...headers };
		if (raw !== null && !reqHeaders["Content-Type"]) {
			reqHeaders["Content-Type"] = "application/json";
		}
		if (raw !== null) {
			reqHeaders["Content-Length"] = Buffer.byteLength(raw);
		}
		const req = http.request(
			{ host: "127.0.0.1", port, method, path: reqPath, headers: reqHeaders },
			(res) => {
				let data = "";
				res.on("data", (chunk) => {
					data += chunk;
				});
				res.on("end", () => {
					let json = null;
					try {
						json = JSON.parse(data);
					} catch {
						json = null;
					}
					resolve({ status: res.statusCode, headers: res.headers, raw: data, json });
				});
			},
		);
		req.on("error", reject);
		if (raw !== null) req.write(raw);
		req.end();
	});
}

test("assertLoopbackHost strictly allows loopback and refuses network interfaces", () => {
	assert.equal(server.assertLoopbackHost("127.0.0.1"), "127.0.0.1");
	assert.equal(server.assertLoopbackHost("localhost"), "127.0.0.1");
	assert.equal(server.assertLoopbackHost("::1"), "::1");
	assert.throws(() => server.assertLoopbackHost("0.0.0.0"), /loopback/i);
	assert.throws(() => server.assertLoopbackHost("::"), /loopback/i);
	assert.throws(() => server.assertLoopbackHost("192.168.1.50"), /loopback/i);
	assert.throws(() => server.createInklingServer({ host: "0.0.0.0" }), /loopback/i);
});

test("HTTP lifecycle: health, status, enqueue, list priority, state transitions, and delete", async () => {
	const dir = tmpDir();
	const storePath = path.join(dir, "jobs.json");
	const handle = await server.startServer({ port: 0, storePath });
	try {
		assert.equal(handle.host, "127.0.0.1");
		assert.equal(handle.authRequired, false);

		const health = await httpRequest({ port: handle.port, reqPath: "/health" });
		assert.equal(health.status, 200);
		assert.equal(health.json.ok, true);
		assert.equal(health.json.queueDepth, 0);
		assert.equal(health.headers["x-content-type-options"], "nosniff");

		// Enqueue two jobs with different priorities (lower number = higher priority)
		const low = await httpRequest({
			port: handle.port,
			method: "POST",
			reqPath: "/jobs",
			body: { kind: "compile-clips", title: "Low prio", priority: 80, payload: { limit: 2 } },
		});
		assert.equal(low.status, 201);
		assert.equal(low.json.job.status, "pending");

		const high = await httpRequest({
			port: handle.port,
			method: "POST",
			reqPath: "/jobs",
			body: { kind: "pre-review", title: "Critical diff", priority: 10 },
		});
		assert.equal(high.status, 201);

		const list = await httpRequest({ port: handle.port, reqPath: "/jobs?status=pending" });
		assert.equal(list.status, 200);
		assert.equal(list.json.jobs.length, 2);
		assert.equal(list.json.jobs[0].id, high.json.job.id);
		assert.equal(list.json.jobs[1].id, low.json.job.id);

		// Valid transitions: pending -> running -> done
		const runRes = await httpRequest({
			port: handle.port,
			method: "PATCH",
			reqPath: `/jobs/${high.json.job.id}`,
			body: { status: "running" },
		});
		assert.equal(runRes.status, 200);
		assert.equal(runRes.json.job.status, "running");

		const doneRes = await httpRequest({
			port: handle.port,
			method: "PATCH",
			reqPath: `/jobs/${high.json.job.id}`,
			body: { status: "done", result: "all checks passed" },
		});
		assert.equal(doneRes.status, 200);
		assert.equal(doneRes.json.job.status, "done");
		assert.equal(doneRes.json.job.result, "all checks passed");

		// Invalid transition: done -> running returns 409
		const badTrans = await httpRequest({
			port: handle.port,
			method: "PATCH",
			reqPath: `/jobs/${high.json.job.id}`,
			body: { status: "running" },
		});
		assert.equal(badTrans.status, 409);

		// Status reflects counts
		const st = await httpRequest({ port: handle.port, reqPath: "/status" });
		assert.equal(st.status, 200);
		assert.equal(st.json.counts.done, 1);
		assert.equal(st.json.counts.pending, 1);

		// Delete job
		const del = await httpRequest({
			port: handle.port,
			method: "DELETE",
			reqPath: `/jobs/${low.json.job.id}`,
		});
		assert.equal(del.status, 200);
		assert.equal(del.json.deleted, true);

		const missing = await httpRequest({ port: handle.port, reqPath: `/jobs/${low.json.job.id}` });
		assert.equal(missing.status, 404);

		// Bad JSON returns 400
		const badJson = await httpRequest({
			port: handle.port,
			method: "POST",
			reqPath: "/jobs",
			body: "{not-json",
		});
		assert.equal(badJson.status, 400);
	} finally {
		await handle.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("bearer token guard protects status and queue endpoints while keeping health minimal", async () => {
	const dir = tmpDir();
	const storePath = path.join(dir, "jobs.json");
	const keyPath = path.join(dir, "api-key");
	const token = server.readOrCreateKey(keyPath);
	const handle = await server.startServer({ port: 0, storePath, tokenFile: keyPath });
	try {
		assert.equal(handle.authRequired, true);

		// /health remains open for liveness without leaking queueDepth
		const health = await httpRequest({ port: handle.port, reqPath: "/health" });
		assert.equal(health.status, 200);
		assert.equal(health.json.ok, true);
		assert.equal(health.json.authRequired, true);
		assert.equal(health.json.queueDepth, undefined);

		// Missing token -> 401
		const noAuth = await httpRequest({ port: handle.port, reqPath: "/status" });
		assert.equal(noAuth.status, 401);
		assert.match(noAuth.headers["www-authenticate"] || "", /Bearer/);

		// Wrong token -> 401
		const wrongAuth = await httpRequest({
			port: handle.port,
			method: "POST",
			reqPath: "/jobs",
			headers: { Authorization: "Bearer wrong-token-value" },
			body: { kind: "echo" },
		});
		assert.equal(wrongAuth.status, 401);

		// Valid Bearer token -> 201 and 200
		const okPost = await httpRequest({
			port: handle.port,
			method: "POST",
			reqPath: "/jobs",
			headers: { Authorization: `Bearer ${token}` },
			body: { kind: "echo", payload: { ping: true } },
		});
		assert.equal(okPost.status, 201);

		const okStatus = await httpRequest({
			port: handle.port,
			reqPath: "/status",
			headers: { Authorization: `Bearer ${token}` },
		});
		assert.equal(okStatus.status, 200);
		assert.equal(okStatus.json.totalJobs, 1);
	} finally {
		await handle.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("operational helpers: readOrCreateKey, stale lock takeover, and copy-truncate log rotation", () => {
	const dir = tmpDir();
	try {
		const keyPath = path.join(dir, "api-key");
		const k1 = server.readOrCreateKey(keyPath);
		const k2 = server.readOrCreateKey(keyPath);
		assert.match(k1, /^[0-9a-f]{64}$/);
		assert.equal(k1, k2);

		const now = 1_000_000_000;
		assert.equal(server.isLockStale(now - 29_000, now), false);
		assert.equal(server.isLockStale(now - 31_000, now), true);

		const lockPath = path.join(dir, "start.lock");
		assert.equal(server.takeLock(lockPath), true);
		assert.equal(server.takeLock(lockPath), false);
		const oldSec = (Date.now() - 10 * 60 * 1000) / 1000;
		fs.utimesSync(lockPath, oldSec, oldSec);
		assert.equal(server.takeLock(lockPath), true);
		server.releaseLock(lockPath);
		assert.equal(fs.existsSync(lockPath), false);

		const logPath = path.join(dir, "inkling.log");
		fs.writeFileSync(logPath, "a".repeat(120), "utf8");
		assert.equal(server.rotateLog(logPath, 50), true);
		assert.equal(fs.readFileSync(`${logPath}.1`, "utf8").length, 120);
		assert.equal(fs.statSync(logPath).size, 0);
		assert.equal(server.rotateLog(logPath, 50), false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
