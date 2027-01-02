const { it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const primary = { provider: "cc", model: "sonnet", level: "high" };
const alternate = { provider: "other", model: "fallback" };
const sample = { ...primary, route: "build", verifiedSuccess: true };
const now = Date.parse("2026-01-02T12:00:00Z");

function fixture(dir, chain = [primary, alternate]) {
	function save(name, data) {
		const file = path.join(dir, name);
		fs.writeFileSync(file, JSON.stringify(data));
		return file;
	}
	return {
		save,
		opts: {
			matrixPath: save("matrix.json", { routes: { build: { chain } } }),
			outcomesPath: path.join(dir, "log.jsonl"),
			route: "build", noHealth: true, now,
		},
	};
}

function securityTests(api, cli, tmp) {
	it("rejects credential shapes across identifiers without writing or echoing them", (t) => {
		const { opts } = fixture(tmp(t));
		const fake = "Z".repeat(30);
		for (const prefix of ["sk-", "gho_", "ghs_", "glpat-", "npm_", "hf_", "xoxb-", "ASIA", "AKIA", "sk_live_", "github_pat_", "AIza", "eyJabc.def."]) {
			for (const field of ["route", "provider", "model", "level"]) {
				const value = prefix + fake;
				assert.throws(() => api.recordOutcome({ ...sample, outcomesPath: opts.outcomesPath, [field]: value }),
					(err) => !err.message.includes(fake), field + " " + prefix);
			}
		}
		for (const value of ["https://name:pass@host", "name:pass@host", "user@host", ["sonnet"], "model\nprompt"]) {
			assert.throws(() => api.recordOutcome({ ...sample, outcomesPath: opts.outcomesPath, model: value }));
		}
		assert.equal(fs.existsSync(opts.outcomesPath), false);
		for (const args of [[fake], ["stats", "--" + fake], ["advise", "--route", fake, "--matrix", opts.matrixPath],
			["advise", "--route", "build", "--now", fake], ["routes", "--matrix", path.join(path.dirname(opts.matrixPath), fake)]]) {
			const r = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", windowsHide: true });
			assert.equal(r.status, 1);
			assert.equal((r.stdout + r.stderr).includes(fake), false);
		}
	});

	it("rejects unsafe metadata in matrix, preferences, account IDs and malformed JSON", (t) => {
		const { opts, save } = fixture(tmp(t));
		const marker = "ghp_" + "z".repeat(24);
		const rejects = (fn) => assert.throws(fn, (err) => !err.message.includes(marker));
		for (const field of ["provider", "model", "level", "via", "optionId", "subagent_type"]) {
			const matrixPath = save("bad.json", { routes: { build: { chain: [{ ...primary, [field]: marker }] } } });
			rejects(() => api.adviseRoute({ ...opts, matrixPath }));
		}
		rejects(() => api.adviseRoute({ ...opts, prefsPath: save("p.json", { routes: { build: { pin: marker } } }) }));
		const healthPath = save("h.json", { accounts: {}, pools: { cc: [marker] } });
		rejects(() => api.adviseRoute({ ...opts, healthPath, noHealth: false }));
		fs.writeFileSync(opts.matrixPath, marker);
		rejects(() => api.loadMatrix(opts.matrixPath));
	});

}

function fileTests(api, tmp) {
	it("reads and appends only regular single-link files", (t) => {
		const dir = tmp(t);
		const { opts } = fixture(dir);
		const file = path.join(dir, "victim");
		fs.writeFileSync(file, "untouched");
		fs.linkSync(file, opts.outcomesPath);
		assert.throws(() => api.loadOutcomes(opts.outcomesPath));
		assert.throws(() => api.recordOutcome({ ...opts, ...sample }));
		assert.equal(fs.readFileSync(file, "utf8"), "untouched");
		assert.throws(() => api.loadMatrix(opts.outcomesPath), /non-regular|unsafe/i);
	});

	it("rejects dangling links and linked parents without creating targets", (t) => {
		const dir = tmp(t);
		const { opts } = fixture(dir);
		const target = path.join(dir, "absent");
		try {
			fs.symlinkSync(target, opts.outcomesPath, "file");
		} catch (err) {
			if (err.code !== "EPERM") throw err;
			fs.symlinkSync(target, opts.outcomesPath, "junction");
		}
		assert.throws(() => api.loadOutcomes(opts.outcomesPath));
		assert.throws(() => api.recordOutcome({ ...opts, ...sample }));
		assert.equal(fs.existsSync(target), false);
		const linked = path.join(dir, "alias");
		fs.symlinkSync(dir, linked, "junction");
		const nested = path.join(linked, "new", "log");
		assert.throws(() => api.recordOutcome({ ...sample, outcomesPath: nested }));
		assert.equal(fs.existsSync(path.join(dir, "new")), false);
	});

	it("refuses an existing file substituted during exclusive creation", (t) => {
		const { opts } = fixture(tmp(t));
		const original = fs.openSync;
		let swapped = false;
		fs.openSync = function (name, ...args) {
			if (!swapped && name === opts.outcomesPath) {
				swapped = true;
				fs.writeFileSync(name, "untouched");
			}
			return original(name, ...args);
		};
		try {
			assert.throws(() => api.recordOutcome({ ...sample, outcomesPath: opts.outcomesPath }));
		} finally {
			fs.openSync = original;
		}
		assert.equal(swapped, true);
		assert.equal(fs.readFileSync(opts.outcomesPath, "utf8"), "untouched");
	});
}

function fileRaceTests(api, tmp) {
	it("detects existing file replacement before reading or writing", (t) => {
		const { opts } = fixture(tmp(t));
		const name = opts.outcomesPath;
		fs.writeFileSync(name, "original");
		const original = fs.openSync;
		let replacements = 0;
		fs.openSync = function (file, ...args) {
			if (file === name) {
				fs.renameSync(name, name + "." + ++replacements);
				const fd = original(name, "wx");
				fs.writeSync(fd, "replacement");
				fs.closeSync(fd);
			}
			return original(file, ...args);
		};
		try {
			assert.throws(() => api.loadOutcomes(name), /changed identity/);
			assert.throws(() => api.recordOutcome({ ...opts, ...sample }), /changed identity/);
		} finally {
			fs.openSync = original;
		}
		assert.equal(replacements, 2);
		assert.equal(fs.readFileSync(name, "utf8"), "replacement");
	});

	it("preserves incomplete tails and enforces the store size cap before appending", (t) => {
		const { opts } = fixture(tmp(t));
		const name = opts.outcomesPath;
		fs.writeFileSync(name, "incomplete");
		api.recordOutcome({ ...opts, ...sample });
		const loaded = api.loadOutcomes(name);
		assert.equal(loaded.skippedLines, 1);
		assert.equal(loaded.records.length, 1);
		assert.ok(fs.readFileSync(name, "utf8").startsWith("incomplete\n"));
		const cap = 25 * 1024 * 1024;
		fs.truncateSync(name, cap);
		assert.throws(() => api.recordOutcome({ ...opts, ...sample }));
		assert.equal(fs.statSync(name).size, cap);
		fs.truncateSync(name, cap + 1);
		assert.throws(() => api.loadOutcomes(name));
	});
}

function healthTests(api, tmp) {
	it("blocks unknown, stale, missing, exhausted and invalid health entries", () => {
		for (const entry of [null, {}, { status: "UNKNOWN" }, { status: "STALE" }, { status: "unexpected" },
			{ status: "OK", stale: true }, { status: "OK", updatedAt: now - 86400000 },
			{ status: "OK", cooldownUntil: now + 1 }, { status: "COOLDOWN", cooldownUntil: 0, resetAt: now + 1 },
			{ status: "COOLDOWN", resetAt: now - 1, burn5hPct: 100 },
			{ status: "COOLDOWN", resetAt: now - 1, burn7dPct: 95 },
			{ status: "COOLDOWN", resetAt: now - 1, remainingPct: 0 },
			{ status: "NEAR_LIMIT", burn7dPct: 101 }, { status: "NEAR_LIMIT", burn5hPct: 100 },
			{ status: "AVAILABLE", burn7dPct: "100" }]) {
			const health = { accounts: { a: entry }, pools: { claude: ["a", "missing"] } };
			const result = api.evaluateProviderHealth("cc", health, now, { maxBurnPct: 95 });
			assert.equal(result.eligible, false, JSON.stringify(entry));
		}
		for (const maxBurnPct of [undefined, 101]) {
			const health = { cc: { status: "NEAR_LIMIT", burn5hPct: 100 } };
			assert.equal(api.evaluateProviderHealth("claude-code", health, now, { maxBurnPct }).eligible, false);
		}
	});

	it("prefers verified accounts, supports pool-less failover and labels missing health", (t) => {
		const { opts, save } = fixture(tmp(t));
		const offline = api.adviseRoute(opts);
		assert.equal(offline.recommended.availabilityVerified, false);
		const check = (data) => api.adviseRoute({ ...opts, healthPath: save("h.json", data), noHealth: false });
		const partial = check({ providers: { other: { status: "OK" } } });
		assert.equal(partial.recommended.provider, "other");
		assert.equal(partial.recommended.availabilityVerified, true);
		const accounts = { first: { pool: "claude", status: "UNKNOWN" }, second: { driver: "claudeAgent", status: "AVAILABLE" } };
		assert.equal(check({ accounts }).recommended.activeAccount, "second");
		assert.equal(check({ accounts: { cc: { status: "ERROR" }, cc_2: { status: "OK" } } }).recommended.activeAccount, "cc_2");
		assert.equal(check({ stale: true, accounts }).recommended, null);
	});
}

function policyTests(api, cli, tmp) {
	it("does not echo rejected CLI metadata, malformed JSON, numeric input or path values", (t) => {
		const dir = tmp(t);
		const { opts } = fixture(dir);
		const fake = "ghu_" + "Y".repeat(30);
		const record = [cli, "record", "--outcomes", opts.outcomesPath, "--route", "build",
			"--provider", "cc", "--model", "sonnet", "--verified-success"];
		fs.writeFileSync(opts.matrixPath, "{" + fake);
		for (const args of [["--level", fake], ["--model", "https://user:" + fake + "@host"],
			["--rework", fake], ["--ts", fake], ["--outcomes", path.join(dir, fake)],
			["--matrix", opts.matrixPath], ["--level", "bad " + fake]]) {
			const r = spawnSync(process.execPath, [...record, ...args], { encoding: "utf8", windowsHide: true });
			assert.equal(r.status, 1);
			assert.equal(r.stdout, "");
			assert.equal(r.stderr.includes(fake), false);
		}
		assert.equal(fs.existsSync(opts.outcomesPath), false);
		assert.equal(fs.existsSync(path.join(dir, fake)), false);
	});

	it("supports named matrix pools when health lacks pool definitions", (t) => {
		const { opts, save } = fixture(tmp(t));
		const matrixPath = save("matrix2.json", { pools: { claudeAgent: ["a", "b"] },
			routes: { build: { chain: [primary, alternate] } } });
		const healthPath = save("h.json", { accounts: { a: { status: "COOLDOWN" }, b: { status: "OK" } } });
		assert.equal(api.adviseRoute({ ...opts, healthPath, matrixPath, noHealth: false }).recommended.activeAccount, "b");
		const healthWithActive = save("h2.json", {
			active: { cc: "b" },
			accounts: { a: { status: "OK" }, b: { status: "OK" } },
		});
		assert.equal(api.adviseRoute({ ...opts, healthPath: healthWithActive, matrixPath, noHealth: false }).recommended.activeAccount, "b");
		const healthOverride = save("h3.json", {
			pools: { claude: ["c"] },
			accounts: { a: { status: "OK" }, b: { status: "OK" }, c: { status: "OK" } },
		});
		assert.equal(api.adviseRoute({ ...opts, healthPath: healthOverride, matrixPath, noHealth: false }).recommended.activeAccount, "c");
		const marker = "ghp_" + "m".repeat(24);
		const badPoolMatrix = save("bad-pool.json", { pools: { claudeAgent: [marker] },
			routes: { build: { chain: [primary] } } });
		assert.throws(() => api.adviseRoute({ ...opts, matrixPath: badPoolMatrix }), (err) => !err.message.includes(marker));
	});

	it("reports why an unavailable pin loses and handles missing candidates", (t) => {
		const { opts, save } = fixture(tmp(t));
		const rank = pin => api.adviseRoute({ ...opts, noHealth: false,
			healthPath: save("health.json", { providers: { other: { status: "AVAILABLE" } } }),
			prefsPath: save("prefs.json", { routes: { build: { pin } } }) });
		assert.match(rank("claude/sonnet").pinFallbackReason, /unverified/);
		assert.match(rank("unknown/model").pinFallbackReason, /not present/);
	});
}

function rankingTests(api, cli, tmp) {
	it("canonicalizes aliases, explains failed pins and intersects all allowlists", (t) => {
		const { opts, save } = fixture(tmp(t));
		const rank = (prefs, extra) => api.adviseRoute({ ...opts, prefsPath: save("pref.json", prefs), ...extra });
		const pin = { routes: { build: { pin: "claude:sonnet" } } };
		assert.equal(rank(pin).recommended.prefMatch, "pin");
		assert.equal(rank({ routes: { build: { prefer: ["claude-code/sonnet"] } } }).recommended.prefMatch, "prefer");
		for (const token of ["claude", "claude-code", "claudeAgent:sonnet", "CLAUDE/sonnet"]) {
			assert.match(rank(pin, { unavailable: [token] }).pinFallbackReason, /marked_unavailable/);
		}
		assert.match(rank({ ...pin, disabledProviders: ["CLAUDE"] }).pinFallbackReason, /disabled_by_pref/);
		assert.match(rank({ ...pin, disabledModels: ["claude-code/sonnet"] }).pinFallbackReason, /disabled_by_pref/);
		assert.equal(rank(pin, { enabledModels: ["claude/sonnet"] }).recommended.provider, "cc");
		const prefs = { enabledModels: ["sonnet"], routes: { build: { enabledModels: ["fallback"] } } };
		assert.equal(rank(prefs).allExcluded, true);
		assert.equal(rank({ enabledModels: ["sonnet"] }, { enabledModels: ["fallback"] }).allExcluded, true);
	});

	it("separates effort evidence, handles duplicate pins and protects perfect runs from the prior", (t) => {
		const { opts, save } = fixture(tmp(t), [{ ...primary, enabled: false }, primary, { ...primary, level: "low" }, alternate]);
		const prefsPath = save("p.json", { routes: { build: { pin: "claude-code/sonnet" } } });
		assert.equal(api.adviseRoute({ ...opts, prefsPath }).pinFallbackReason, null);
		for (let i = 0; i < 5; i++) {
			api.recordOutcome({ ...opts, ...sample, costUsd: 8, tokens: 500000, durationMs: 360000 });
			api.recordOutcome({ ...opts, ...sample, level: "low", verifiedSuccess: false });
			api.recordOutcome({ ...opts, ...sample, level: null });
		}
		const out = api.adviseRoute(opts);
		assert.equal(out.recommended.level, "high");
		assert.equal(out.recommended.evidence.samples, 5);
		assert.equal(out.ranked.at(-1).evidence.verifiedSuccessRate, 0);
		assert.deepEqual(api.summarizeOutcomes(opts).routes.build.map(x => x.level).sort(), ["high", "low", null]);
	});

	it("reports skipped lines and health uncertainty for advise and rank without leaking content", (t) => {
		const { opts } = fixture(tmp(t));
		fs.writeFileSync(opts.outcomesPath, "broken-private-line\n");
		for (const cmd of ["advise", "rank"]) {
			const args = [cli, cmd, "--route", "build", "--matrix", opts.matrixPath, "--outcomes", opts.outcomesPath, "--no-health"];
			const r = spawnSync(process.execPath, args, { encoding: "utf8", windowsHide: true });
			assert.equal(r.status, 0, r.stderr);
			assert.match(r.stdout, /skipped 1/i);
			assert.match(r.stdout, /unverified/i);
			assert.doesNotMatch(r.stdout + r.stderr, /broken-private-line/);
		}
	});
}

module.exports = (cli, tmp) => {
	const api = require(cli);
	securityTests(api, cli, tmp);
	fileTests(api, tmp);
	fileRaceTests(api, tmp);
	healthTests(api, tmp);
	policyTests(api, cli, tmp);
	rankingTests(api, cli, tmp);
};

const modules = ["outcomes.js", "outcomes-config.js", "outcomes-io.js", "outcomes-health.js", "outcomes-records.js"];
module.exports.modules = modules;

module.exports.install = (dir, cli, matrix, portable = false) => {
	const bin = path.join(dir, portable ? "scripts" : "bin");
	fs.mkdirSync(bin);
	for (const name of modules) fs.copyFileSync(path.join(path.dirname(cli), name), path.join(bin, name));
	const matrixPath = path.join(dir, portable ? "src/router" : "", "route-matrix.json");
	fs.mkdirSync(path.dirname(matrixPath), { recursive: true });
	fs.writeFileSync(matrixPath, JSON.stringify(matrix));
	return { cli: path.join(bin, "outcomes.js"), matrixPath };
};
