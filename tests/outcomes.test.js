// Isolated tests for portable advisory route outcomes CLI (scripts/outcomes.js).
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const regression = require("./outcomes-regression");
const CLI = path.resolve(__dirname, "..", "scripts", "outcomes.js");

regression(CLI, makeTmpDir);

function makeTmpDir(t, prefix = "sb-outcomes-") {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function writeJson(filePath, data) {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
	return filePath;
}

function runCli(args, opts = {}) {
	return spawnSync(process.execPath, [opts.cli || CLI, ...args], {
		encoding: "utf8",
		windowsHide: true,
		env: {
			...process.env,
			SHADIBRAIN_ROUTE_MATRIX: "",
			SUPERBRAIN_ROUTE_MATRIX: "",
			SHADIBRAIN_ACCOUNT_HEALTH: "",
			SUPERBRAIN_ACCOUNT_HEALTH: "",
			SHADIBRAIN_OUTCOMES_FILE: "",
			SHADIBRAIN_OUTCOMES_ENABLED: "",
			...(opts.env || {}),
		},
		cwd: opts.cwd,
	});
}

function samplePools() {
	return {
		antigravity: ["antigravity", "antigravity_2"],
		claudeAgent: ["claudeAgent", "claudeAgent_2"],
		cursor: ["cursor"],
		codex: ["codex"],
	};
}

function buildRoute() {
	return {
		when: "CLI compile, deps, error recovery",
		chain: [
			{
				via: "agent",
				provider: "cc",
				model: "sonnet",
				optionId: "effort",
				level: "high",
				subagent_type: "build",
			},
			{
				via: "delegate",
				provider: "antigravity",
				model: "claude-sonnet-5-5",
				optionId: "thought_level",
				level: "high",
			},
			{
				via: "delegate",
				provider: "cursor",
				model: "gpt-6.2-sol",
				optionId: "reasoning",
				level: "high",
			},
			{
				via: "delegate",
				provider: "codex",
				model: "gpt-6.2-sol",
				optionId: "reasoningEffort",
				level: "high",
			},
		],
	};
}

function sampleMatrix() {
	return {
		version: 1,
		pools: samplePools(),
		routes: {
			build: buildRoute(),
			search: {
				when: "wide read-only search",
				chain: [
					{ provider: "claude-code", model: "haiku", effort: "low", subagent: "Explore" },
					{ provider: "claude-code", model: "sonnet", effort: "low", subagent: "Explore", enabled: false },
					{ provider: "cursor", model: "grok-4.7", effort: "low" },
				],
			},
		},
	};
}

describe("outcomes CLI: matrix order, enabled models, and fallback", () => {
	it("preserves route-matrix order in cold-start mode and honors enabled=false entries", (t) => {
		const dir = makeTmpDir(t);
		const matrixPath = writeJson(path.join(dir, "route-matrix.json"), sampleMatrix());

		const res = runCli(["advise", "--route", "build", "--matrix", matrixPath, "--no-health", "--json"]);
		assert.equal(res.status, 0, res.stderr);
		const out = JSON.parse(res.stdout);
		assert.equal(out.route, "build");
		assert.equal(out.coldStart, true);
		assert.equal(out.outcomesOptIn, false);
		assert.equal(out.recommended.provider, "cc");
		assert.equal(out.recommended.model, "sonnet");
		assert.deepEqual(
			out.ranked.map((c) => `${c.provider}/${c.model}`),
			["cc/sonnet", "antigravity/claude-sonnet-5-5", "cursor/gpt-6.2-sol", "codex/gpt-6.2-sol"],
		);

		const resSearch = runCli(["advise", "--route", "search", "--matrix", matrixPath, "--no-health", "--json"]);
		assert.equal(resSearch.status, 0, resSearch.stderr);
		const searchOut = JSON.parse(resSearch.stdout);
		assert.deepEqual(
			searchOut.ranked.map((c) => `${c.provider}/${c.model}`),
			["claude-code/haiku", "cursor/grok-4.7"],
		);
		assert.equal(searchOut.excluded.length, 1);
		assert.equal(searchOut.excluded[0].model, "sonnet");
		assert.equal(searchOut.excluded[0].reason, "disabled_in_matrix");
	});

	it("falls back in matrix order when primary models are excluded via --enabled-models or --unavailable", (t) => {
		const dir = makeTmpDir(t);
		const matrixPath = writeJson(path.join(dir, "route-matrix.json"), sampleMatrix());

		const res = runCli([
			"advise",
			"--route",
			"build",
			"--matrix",
			matrixPath,
			"--no-health",
			"--enabled-models",
			"cursor/gpt-6.2-sol,codex/gpt-6.2-sol",
			"--unavailable",
			"cursor",
			"--json",
		]);
		assert.equal(res.status, 0, res.stderr);
		const out = JSON.parse(res.stdout);
		assert.equal(out.recommended.provider, "codex");
		assert.equal(out.recommended.model, "gpt-6.2-sol");
		assert.equal(out.fallbackUsed, true);
		assert.equal(out.excluded.length, 3);
	});
});

describe("outcomes CLI: quota exclusion, pool failover, and project prefs", () => {
	it("excludes quota-exhausted and disabled pools in account-health.json while failing over inside multi-account pools", (t) => {
		const dir = makeTmpDir(t);
		const matrixPath = writeJson(path.join(dir, "route-matrix.json"), sampleMatrix());
		checkActivePool(dir, matrixPath);

		checkCooldownRecovery(dir, matrixPath);
	});

	it("supports portable provider health map and max-burn-pct cutoff", (t) => {
		const dir = makeTmpDir(t);
		const matrixPath = writeJson(path.join(dir, "route-matrix.json"), sampleMatrix());
		const healthPath = writeJson(path.join(dir, "provider-health.json"), {
			providers: {
				cc: { status: "quota_exhausted", cooldownUntil: Date.parse("2026-12-29T18:00:00Z") },
				antigravity: { status: "healthy", burn5hPct: 92 },
				cursor: { status: "healthy", burn5hPct: 25 },
				codex: { status: "healthy", quotaRemaining: 0 },
			},
		});

		const res = runCli([
			"advise",
			"--route",
			"build",
			"--matrix",
			matrixPath,
			"--health",
			healthPath,
			"--max-burn-pct",
			"80",
			"--now",
			"2026-12-29T15:00:00Z",
			"--json",
		]);
		assert.equal(res.status, 0, res.stderr);
		const out = JSON.parse(res.stdout);
		assert.equal(out.recommended.provider, "cursor");
		assert.equal(out.ranked.length, 1);
		assert.equal(out.excluded.length, 3);
	});

	it("honors explicit project prefs (pin, prefer, disabledModels) and falls back when pinned model is quota-excluded", (t) => {
		const dir = makeTmpDir(t);
		const matrixPath = writeJson(path.join(dir, "route-matrix.json"), sampleMatrix());
		const prefsPath = writeJson(path.join(dir, ".shadibrain", "route-prefs.json"), {
			version: 1,
			disabledProviders: ["codex"],
			routes: {
				build: {
					pin: "cursor/gpt-6.2-sol",
					prefer: ["antigravity/claude-sonnet-5-5"],
				},
			},
		});

		const resPinned = runCli([
			"advise",
			"--route",
			"build",
			"--matrix",
			matrixPath,
			"--no-health",
			"--project",
			dir,
			"--json",
		]);
		assert.equal(resPinned.status, 0, resPinned.stderr);
		const outPinned = JSON.parse(resPinned.stdout);
		assert.equal(outPinned.prefsPath, prefsPath);
		assert.equal(outPinned.recommended.provider, "cursor");
		assert.equal(outPinned.recommended.prefMatch, "pin");
		assert.equal(outPinned.ranked[1].provider, "antigravity");
		assert.equal(outPinned.ranked[1].prefMatch, "prefer");
		assert.ok(outPinned.excluded.some((e) => e.provider === "codex" && e.reason === "disabled_by_pref"));

		checkPinFallback(dir, matrixPath, prefsPath);
	});
});

describe("outcomes CLI: opt-in sanitized recording, ranking, and invalid inputs", () => {
	it("records sanitized outcomes with hashed project id, enforces cold-start below min-evidence, and ranks by success/rework/cost/tokens/time", (t) => {
		const dir = makeTmpDir(t);
		const matrixPath = writeJson(path.join(dir, "route-matrix.json"), sampleMatrix());
		const matrixBefore = fs.readFileSync(matrixPath, "utf8");
		const outcomesPath = path.join(dir, "outcomes.jsonl");

		const rec = (args) => {
			const r = runCli(["record", "--outcomes", outcomesPath, "--matrix", matrixPath, ...args, "--json"]);
			assert.equal(r.status, 0, r.stderr);
			return JSON.parse(r.stdout);
		};

		checkColdStart(rec, dir, matrixPath, outcomesPath);

		addRankingSamples(rec, dir);

		checkRankAndStats(matrixPath, outcomesPath);

		// Prove route-matrix.json was never modified
		assert.equal(fs.readFileSync(matrixPath, "utf8"), matrixBefore);
	});

	it("ranks lower cost/tokens/time ahead on equal verified success and supports project-scoped filtering", (t) => {
		const dir = makeTmpDir(t);
		const matrixPath = writeJson(path.join(dir, "route-matrix.json"), sampleMatrix());
		const outcomesPath = path.join(dir, "outcomes.jsonl");

		const rec = (args) => {
			const r = runCli(["record", "--outcomes", outcomesPath, "--matrix", matrixPath, ...args]);
			assert.equal(r.status, 0, r.stderr);
		};

		// In project alpha: cc and cursor both 5/5 with 0 rework, but cursor is cheaper/faster/fewer tokens
		for (let i = 0; i < 5; i++) {
			rec([
				"--route", "build", "--provider", "cc", "--model", "sonnet",
				"--verified-success", "--rework", "0", "--cost-usd", "0.80",
				"--tokens", "120000", "--duration-ms", "110000", "--project-id", "alpha",
			]);
			rec([
				"--route", "build", "--provider", "cursor", "--model", "gpt-6.2-sol",
				"--verified-success", "--rework", "0", "--cost-usd", "0.05",
				"--tokens", "8000", "--duration-ms", "12000", "--project-id", "alpha",
			]);
		}
		// In project beta: no records -> project-scoped query stays cold-start!
		const alphaRes = runCli([
			"advise", "--route", "build", "--matrix", matrixPath, "--no-health",
			"--outcomes", outcomesPath, "--project-id", "alpha", "--project-scope", "--json",
		]);
		assert.equal(alphaRes.status, 0, alphaRes.stderr);
		assert.equal(JSON.parse(alphaRes.stdout).recommended.provider, "cursor");

		const betaRes = runCli([
			"advise", "--route", "build", "--matrix", matrixPath, "--no-health",
			"--outcomes", outcomesPath, "--project-id", "beta", "--project-scope", "--json",
		]);
		assert.equal(betaRes.status, 0, betaRes.stderr);
		const betaOut = JSON.parse(betaRes.stdout);
		assert.equal(betaOut.coldStart, true);
		assert.equal(betaOut.recommended.provider, "cc");
	});

	it("rejects raw prompts, secret-like inputs, invalid numbers, unknown routes, bad prefs, and malformed flags", (t) => {
		const dir = makeTmpDir(t);
		const matrixPath = writeJson(path.join(dir, "route-matrix.json"), sampleMatrix());
		const outcomesPath = path.join(dir, "outcomes.jsonl");

		const badCases = [
			// Raw prompt flag must be rejected
			["record", "--outcomes", outcomesPath, "--route", "build", "--provider", "cc", "--model", "sonnet", "--verified-success", "--prompt", "secret prompt"],
			// Secret-looking string in model/project-id must be rejected
			["record", "--outcomes", outcomesPath, "--route", "build", "--provider", "cc", "--model", "sk-proj-1234567890abcdef", "--verified-success"],
			// Neither --verified-success nor --failed
			["record", "--outcomes", outcomesPath, "--route", "build", "--provider", "cc", "--model", "sonnet"],
			// Both --verified-success and --failed
			["record", "--outcomes", outcomesPath, "--route", "build", "--provider", "cc", "--model", "sonnet", "--verified-success", "--failed"],
			// Negative cost
			["record", "--outcomes", outcomesPath, "--route", "build", "--provider", "cc", "--model", "sonnet", "--verified-success", "--cost-usd", "-1"],
			// Non-integer rework
			["record", "--outcomes", outcomesPath, "--route", "build", "--provider", "cc", "--model", "sonnet", "--verified-success", "--rework", "1.5"],
			// Unknown route against matrix
			["record", "--outcomes", outcomesPath, "--matrix", matrixPath, "--route", "nonexistent", "--provider", "cc", "--model", "sonnet", "--verified-success"],
			// Advise missing route
			["advise", "--matrix", matrixPath, "--no-health"],
			// Advise unknown route
			["advise", "--route", "does-not-exist", "--matrix", matrixPath, "--no-health"],
			// Invalid min-evidence
			["advise", "--route", "build", "--matrix", matrixPath, "--no-health", "--min-evidence", "0"],
			// Invalid timestamp
			["advise", "--route", "build", "--matrix", matrixPath, "--no-health", "--now", "not-a-date"],
			// Missing explicit health path
			["advise", "--route", "build", "--matrix", matrixPath, "--health", path.join(dir, "missing.json")],
		];

		for (const argv of badCases) {
			const r = runCli(argv);
			assert.equal(r.status, 1, `Expected exit 1 for: ${argv.join(" ")}; stdout=${r.stdout}`);
			assert.match(r.stderr, /outcomes error:/);
		}
		// No bad record should have been written
		assert.equal(fs.existsSync(outcomesPath), false);

		// Invalid project prefs with unknown key or prototype pollution rejected
		const badPrefs = writeJson(path.join(dir, "bad-prefs.json"), { version: 1, prompt: "no" });
		const rBadPrefs = runCli(["advise", "--route", "build", "--matrix", matrixPath, "--no-health", "--prefs", badPrefs]);
		assert.equal(rBadPrefs.status, 1);
		assert.match(rBadPrefs.stderr, /Unknown project prefs key/);

		const protoPrefs = path.join(dir, "proto-prefs.json");
		fs.writeFileSync(protoPrefs, '{"__proto__":{"polluted":true}}', "utf8");
		const rProto = runCli(["advise", "--route", "build", "--matrix", matrixPath, "--no-health", "--prefs", protoPrefs]);
		assert.equal(rProto.status, 1);
		assert.match(rProto.stderr, /unsafe key/i);

		checkInvalidStores(dir);
	});

	it("returns clean allExcluded advisory when every candidate is excluded and discovers repo route-matrix.json by default", (t) => {
		const dir = makeTmpDir(t);
		const matrixPath = writeJson(path.join(dir, "route-matrix.json"), sampleMatrix());
		const rAll = runCli([
			"advise",
			"--route", "build",
			"--matrix", matrixPath,
			"--no-health",
			"--unavailable", "cc,antigravity,cursor,codex",
			"--json",
		]);
		assert.equal(rAll.status, 0, rAll.stderr);
		const outAll = JSON.parse(rAll.stdout);
		assert.equal(outAll.allExcluded, true);
		assert.equal(outAll.recommended, null);
		assert.equal(outAll.fallbackUsed, false);
		assert.equal(outAll.excluded.length, 4);

		const copy = regression.install(makeTmpDir(t), CLI, {
			routes: { build: { chain: [{ provider: "claude-code", model: "sonnet" }] } },
		}, true);
		const rDefault = runCli(["advise", "--route", "build", "--no-health", "--json"], copy);
		assert.equal(rDefault.status, 0, rDefault.stderr);
		const outDef = JSON.parse(rDefault.stdout);
		assert.equal(outDef.recommended.provider, "claude-code");
		assert.equal(outDef.recommended.model, "sonnet");
		assert.equal(outDef.matrixPath, copy.matrixPath);
	});
});




function checkInvalidStores(dir) {
	// Corrupted/unsafe lines in outcomes.jsonl are skipped cleanly and never leak raw prompts
	const mixedOutcomes = path.join(dir, "mixed.jsonl");
	fs.writeFileSync(
		mixedOutcomes,
		[
			"not valid json",
			JSON.stringify({ v: 1, route: "build", provider: "cc", model: "sonnet", verifiedSuccess: true, prompt: "disallowed raw prompt" }),
			JSON.stringify({ v: 1, route: "build", provider: "cc", model: "sonnet", verifiedSuccess: true, reworkCount: 0, costUsd: 0.1 }),
		].join("\n") + "\n",
		"utf8",
	);
	const rStats = runCli(["stats", "--outcomes", mixedOutcomes, "--json"]);
	assert.equal(rStats.status, 0, rStats.stderr);
	const st = JSON.parse(rStats.stdout);
	assert.equal(st.totalRecords, 1);
	assert.equal(st.skippedLines, 2);

	// Refuses non-regular outcomes path (directory)
	const rDir = runCli([
		"record", "--outcomes", dir, "--route", "build",
		"--provider", "cc", "--model", "sonnet", "--verified-success",
	]);
	assert.equal(rDir.status, 1);
	assert.match(rDir.stderr, /non-regular or symlink/i);
}

function checkRankAndStats(matrixPath, outcomesPath) {
	const rankedRes = runCli([
		"advise",
		"--route", "build",
		"--matrix", matrixPath,
		"--no-health",
		"--outcomes", outcomesPath,
		"--min-evidence", "5",
		"--json",
	]);
	assert.equal(rankedRes.status, 0, rankedRes.stderr);
	const rankedOut = JSON.parse(rankedRes.stdout);
	assert.equal(rankedOut.coldStart, false);
	assert.equal(rankedOut.recommended.provider, "cursor");
	assert.equal(rankedOut.recommended.model, "gpt-6.2-sol");
	// Order: cursor (5/5, 0 rework, cheap/fast) > antigravity (5/5, 1 rework, costly) > codex (unproven prior 0.70) > cc (2/5, 2 rework)
	assert.deepEqual(
		rankedOut.ranked.map((c) => c.provider),
		["cursor", "antigravity", "codex", "cc"],
	);
	assert.ok(rankedOut.ranked[0].score > rankedOut.ranked[1].score);
	assert.ok(rankedOut.ranked[2].score > rankedOut.ranked[3].score);

	// Stats command summarizes sanitized records cleanly
	const statsRes = runCli(["stats", "--outcomes", outcomesPath, "--route", "build", "--json"]);
	assert.equal(statsRes.status, 0, statsRes.stderr);
	const statsOut = JSON.parse(statsRes.stdout);
	assert.equal(statsOut.totalRecords, 15);
	assert.equal(statsOut.skippedLines, 0);

	// Verify --no-outcomes forces cold-start matrix order even when outcomes file is given
	const disabledRes = runCli([
		"advise",
		"--route", "build",
		"--matrix", matrixPath,
		"--no-health",
		"--outcomes", outcomesPath,
		"--no-outcomes",
		"--json",
	]);
	assert.equal(disabledRes.status, 0, disabledRes.stderr);
	const disabledOut = JSON.parse(disabledRes.stdout);
	assert.equal(disabledOut.outcomesOptIn, false);
	assert.equal(disabledOut.recommended.provider, "cc");
}

function addRankingSamples(rec, dir) {
	// Reach minEvidence (5) for cc (poor: 2/5 success, high rework & cost),
	// antigravity (5/5 success, high rework/cost/time), and cursor (5/5 success, 0 rework, low cost/tokens/time)
	for (let i = 0; i < 5; i++) {
		rec([
			"--route", "build",
			"--provider", "cc",
			"--model", "sonnet",
			i < 2 ? "--verified-success" : "--failed",
			"--rework", "2",
			"--cost-usd", "0.40",
			"--tokens", "80000",
			"--duration-ms", "95000",
			"--project", dir,
		]);
		rec([
			"--route", "build",
			"--provider", "antigravity",
			"--model", "claude-sonnet-5-5",
			"--verified-success",
			"--rework", "1",
			"--cost-usd", "0.35",
			"--tokens", "70000",
			"--duration-ms", "85000",
			"--project", dir,
		]);
	}
	for (let i = 0; i < 3; i++) {
		rec([
			"--route", "build",
			"--provider", "cursor",
			"--model", "gpt-6.2-sol",
			"--verified-success",
			"--rework", "0",
			"--cost-usd", "0.03",
			"--tokens", "5000",
			"--duration-ms", "9000",
			"--project", dir,
		]);
	}
}

function checkColdStart(rec, dir, matrixPath, outcomesPath) {
	// Record 2 samples (< minEvidence 5): advise MUST stay in cold-start matrix order
	for (let i = 0; i < 2; i++) {
		const written = rec([
			"--route", "build",
			"--provider", "cursor",
			"--model", "gpt-6.2-sol",
			"--level", "high",
			"--verified-success",
			"--rework", "0",
			"--cost-usd", "0.03",
			"--tokens-in", "4000",
			"--tokens-out", "800",
			"--duration-ms", "9000",
			"--project", dir,
		]);
		assert.equal(written.verifiedSuccess, true);
		assert.equal(written.tokens, 4800);
		assert.match(written.projectHash, /^[a-f0-9]{12}$/);
		// Raw local path must NEVER appear in stored file
		const rawFile = fs.readFileSync(outcomesPath, "utf8");
		assert.equal(rawFile.includes(dir), false);
	}

	const cold = runCli([
		"advise",
		"--route", "build",
		"--matrix", matrixPath,
		"--no-health",
		"--outcomes", outcomesPath,
		"--min-evidence", "5",
		"--json",
	]);
	assert.equal(cold.status, 0, cold.stderr);
	const coldOut = JSON.parse(cold.stdout);
	assert.equal(coldOut.outcomesOptIn, true);
	assert.equal(coldOut.coldStart, true);
	assert.equal(coldOut.recommended.provider, "cc");
}

function checkPinFallback(dir, matrixPath, prefsPath) {
	// Now exclude cursor via quota -> pin must NOT force unavailable model; falls back to prefer (antigravity)
	const healthPath = writeJson(path.join(dir, "health.json"), {
		providers: {
			cursor: { status: "quota_exhausted", cooldownUntil: Date.parse("2026-12-29T20:00:00Z") },
		},
	});
	const resFallback = runCli([
		"advise",
		"--route",
		"build",
		"--matrix",
		matrixPath,
		"--health",
		healthPath,
		"--prefs",
		prefsPath,
		"--now",
		"2026-12-29T15:00:00Z",
		"--json",
	]);
	assert.equal(resFallback.status, 0, resFallback.stderr);
	const outFallback = JSON.parse(resFallback.stdout);
	assert.equal(outFallback.recommended.provider, "antigravity");
	assert.ok(outFallback.pinFallbackReason);
}

function checkCooldownRecovery(dir, matrixPath) {
	// Now exclude near-limit AND exhaust claudeAgent_2 -> all excluded cleanly (no crash)
	const health2 = writeJson(path.join(dir, "account-health-2.json"), {
		version: 1,
		pools: samplePools(),
		accounts: {
			claudeAgent: { id: "claudeAgent", enabled: true, status: "COOLDOWN", resetAt: "2026-12-29T18:00:00Z" },
			claudeAgent_2: { id: "claudeAgent_2", enabled: true, status: "DISCONNECTED" },
			antigravity: { id: "antigravity", enabled: true, status: "COOLDOWN", resetAt: "2026-12-29T14:00:00Z" },
			cursor: { id: "cursor", enabled: true, status: "NEAR_LIMIT", burn5hPct: 88 },
			codex: { id: "codex", enabled: true, status: "DUPLICATE_ACCOUNT" },
		},
	});
	// At 15:00Z, antigravity cooldown (14:00Z) has expired, so antigravity recovers!
	// cursor is NEAR_LIMIT and excluded by --exclude-near-limit!
	const res2 = runCli([
		"advise",
		"--route",
		"build",
		"--matrix",
		matrixPath,
		"--health",
		health2,
		"--exclude-near-limit",
		"--now",
		"2026-12-29T15:00:00Z",
		"--json",
	]);
	assert.equal(res2.status, 0, res2.stderr);
	const out2 = JSON.parse(res2.stdout);
	assert.equal(out2.recommended.provider, "antigravity");
	assert.equal(out2.fallbackUsed, true);
	assert.ok(out2.excluded.some((e) => e.provider === "cursor" && e.reason.includes("near_limit")));
	assert.ok(out2.excluded.some((e) => e.provider === "cc"));
	assert.ok(out2.excluded.some((e) => e.provider === "codex"));
}

function checkActivePool(dir, matrixPath) {
	const healthPath = writeJson(path.join(dir, "account-health.json"), {
		version: 1,
		pools: samplePools(),
		active: {
			claudeAgent: "claudeAgent_2",
			antigravity: null,
			cursor: "cursor",
			codex: null,
		},
		accounts: {
			claudeAgent: { id: "claudeAgent", enabled: true, status: "COOLDOWN", resetAt: "2026-12-29T18:00:00Z" },
			claudeAgent_2: { id: "claudeAgent_2", enabled: true, status: "AVAILABLE", burn5hPct: 12 },
			antigravity: { id: "antigravity", enabled: true, status: "COOLDOWN", resetAt: "2026-12-29T18:00:00Z" },
			antigravity_2: { id: "antigravity_2", enabled: false, status: "DISABLED" },
			cursor: { id: "cursor", enabled: true, status: "NEAR_LIMIT", burn5hPct: 88, softLimitPct: 80 },
			codex: { id: "codex", enabled: true, status: "EXHAUSTED", burn5hPct: 100 },
		},
	});

	const res = runCli([
		"advise",
		"--route",
		"build",
		"--matrix",
		matrixPath,
		"--health",
		healthPath,
		"--now",
		"2026-12-29T15:00:00Z",
		"--json",
	]);
	assert.equal(res.status, 0, res.stderr);
	const out = JSON.parse(res.stdout);
	// cc maps to claudeAgent pool where claudeAgent_2 is AVAILABLE
	assert.equal(out.recommended.provider, "cc");
	assert.equal(out.recommended.activeAccount, "claudeAgent_2");
	assert.deepEqual(
		out.ranked.map((c) => c.provider),
		["cc", "cursor"],
	);
	assert.equal(out.ranked[1].quotaWarning, true);
	assert.deepEqual(
		out.excluded.map((c) => c.provider),
		["antigravity", "codex"],
	);
}
