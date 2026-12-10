const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const {
	readGitBranchFromFile,
	findPluginStatusline,
	readTelemetryBar,
	parseHookInput,
	collectSnapshot,
	formatStatusline,
} = require("../src/core/statusline");

const CLI = path.resolve(__dirname, "..", "bin", "shadibrain.js");

function makeTempDir(prefix = "sb-statusline-") {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("findPluginStatusline returns null when plugin cache dir does not exist", () => {
	const dir = makeTempDir();
	try {
		assert.equal(findPluginStatusline(dir, "concise-ste"), null);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("findPluginStatusline picks newest hook by mtime across hash dirs", () => {
	const dir = makeTempDir();
	try {
		const base = path.join(
			dir,
			"plugins",
			"cache",
			"concise-ste",
			"concise-ste",
		);
		const olderDir = path.join(base, "zzzz9999", "src", "hooks");
		const newerDir = path.join(base, "aaaa1111", "src", "hooks");
		const emptyDir = path.join(base, "cccc5555");
		fs.mkdirSync(olderDir, { recursive: true });
		fs.mkdirSync(newerDir, { recursive: true });
		fs.mkdirSync(emptyDir, { recursive: true });

		const olderHook = path.join(olderDir, "concise-ste-statusline.js");
		const newerHook = path.join(newerDir, "concise-ste-statusline.mjs");
		fs.writeFileSync(olderHook, "// older\n");
		fs.writeFileSync(newerHook, "// newer\n");

		const tOld = new Date("2026-01-01T00:00:00Z");
		const tNew = new Date("2026-06-01T00:00:00Z");
		fs.utimesSync(olderHook, tOld, tOld);
		fs.utimesSync(newerHook, tNew, tNew);

		assert.equal(findPluginStatusline(dir, "concise-ste"), newerHook);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("readGitBranchFromFile reads branch, detached SHA, and worktree .git pointer", () => {
	const dir = makeTempDir();
	try {
		const repo = path.join(dir, "repo");
		fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
		fs.writeFileSync(
			path.join(repo, ".git", "HEAD"),
			"ref: refs/heads/feat/day1\n",
		);
		assert.deepEqual(readGitBranchFromFile(repo), {
			root: repo,
			branch: "feat/day1",
		});

		fs.writeFileSync(
			path.join(repo, ".git", "HEAD"),
			"5d87e5a66d52c943ea50e875fd4a49d7b7c089da\n",
		);
		assert.deepEqual(readGitBranchFromFile(repo), {
			root: repo,
			branch: "5d87e5a",
		});

		const wtGitDir = path.join(dir, "wt-git");
		const wt = path.join(dir, "worktree");
		fs.mkdirSync(wtGitDir, { recursive: true });
		fs.mkdirSync(wt, { recursive: true });
		fs.writeFileSync(
			path.join(wtGitDir, "HEAD"),
			"ref: refs/heads/wt-branch\n",
		);
		fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${wtGitDir}\n`);
		assert.deepEqual(readGitBranchFromFile(wt), {
			root: wt,
			branch: "wt-branch",
		});
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("readTelemetryBar formats active, near-limit, cooldown, and cache hit metrics", () => {
	const dir = makeTempDir();
	try {
		const now = Date.parse("2026-12-13T12:00:00.000Z");
		fs.writeFileSync(
			path.join(dir, "provider-health.json"),
			JSON.stringify({
				pools: { primary: ["p2", "p1", "p3", "p4"] },
				providers: {
					p1: {
						short: "c1",
						priority: 1,
						status: "OK",
						burn5hPct: 24,
						burn7dPct: 12,
					},
					p2: {
						short: "c2",
						priority: 2,
						status: "NEAR_LIMIT",
						burn5hPct: 88,
						burn7dPct: 40,
					},
					p3: {
						short: "c3",
						priority: 3,
						status: "COOLDOWN",
						resetAt: "2026-12-13T14:15:00.000Z",
					},
					p4: { short: "c4", priority: 4, status: "DISABLED", burn5hPct: 0 },
				},
			}),
		);
		fs.writeFileSync(
			path.join(dir, "booster-telemetry.json"),
			JSON.stringify({ cacheHitPct: 86.4 }),
		);

		const bar = readTelemetryBar(dir, now);
		assert.equal(bar, "[c1:24% c2:88%! c3:CD(2h15m) | cache:86%]");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("formatStatusline produces deterministic wide, compact, and maxWidth snapshots", () => {
	const snapshot = {
		profile: "standard",
		project: "shadibrain",
		git: { inRepo: true, branch: "main", dirty: true },
		model: "Sonnet 5.5",
		contextUsedPct: 42,
		budget: {
			estTokens: 652,
			estSessionTokens: 652,
			totalChars: 2608,
			status: "ok",
		},
		telemetryBar: "[c1:20% | cache:91%]",
	};

	const wide = formatStatusline(snapshot, { width: 120 });
	assert.equal(
		wide,
		"sb:standard | shadibrain@main* | Sonnet 5.5 | ctx:42% | inj:652t | [c1:20% | cache:91%]",
	);

	const compact = formatStatusline(snapshot, { width: 60 });
	assert.equal(compact, "sb:standard | shadibrain@main* | ctx:42% | inj:652t");

	const warnSnap = {
		...snapshot,
		budget: { ...snapshot.budget, status: "warn", estTokens: 3500 },
	};
	assert.match(
		formatStatusline(warnSnap, { compact: true }),
		/inj:3500t\(WARN\)/,
	);

	const capped = formatStatusline(snapshot, { width: 120, maxWidth: 30 });
	assert.equal(capped.length, 30);
	assert.ok(capped.endsWith("..."));
});

test("parseHookInput fails open on empty and malformed JSON", () => {
	assert.deepEqual(parseHookInput(""), {});
	assert.deepEqual(parseHookInput("{bad json"), {});
	assert.deepEqual(parseHookInput('{"cwd":"/tmp/demo"}'), { cwd: "/tmp/demo" });
});

test("CLI statusline renders JSON and piped Claude Code hook context", () => {
	const dir = makeTempDir();
	try {
		const fakeClaude = path.join(dir, ".claude");
		fs.mkdirSync(fakeClaude, { recursive: true });
		fs.writeFileSync(path.join(fakeClaude, "CLAUDE.md"), "# Minimal\n");
		const repo = path.join(dir, "demo-app");
		fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
		fs.writeFileSync(
			path.join(repo, ".git", "HEAD"),
			"ref: refs/heads/release\n",
		);

		const hookPayload = JSON.stringify({
			cwd: repo,
			model: { display_name: "Opus 4.6" },
			context_window: { used_percentage: 31.4 },
		});

		const r = spawnSync(
			process.execPath,
			[CLI, "statusline", "--claude-dir", fakeClaude, "--width", "120"],
			{ input: hookPayload, encoding: "utf8" },
		);
		assert.equal(r.status, 0, r.stderr);
		assert.match(
			r.stdout,
			/sb:standard \| demo-app@release \| Opus 4\.6 \| ctx:31% \| inj:\d+t/,
		);

		const snap = collectSnapshot({
			claudeDir: fakeClaude,
			cwd: repo,
			stdinText: hookPayload,
			checkDirty: false,
		});
		assert.equal(snap.project, "demo-app");
		assert.equal(snap.git.branch, "release");
		assert.equal(snap.model, "Opus 4.6");
		assert.equal(snap.contextUsedPct, 31);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
