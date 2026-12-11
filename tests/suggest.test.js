// Deterministic tests for shadibrain suggest: repo-state ranking and offline sequence mining.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const {
	readActions,
	countSequences,
	pickItems,
	mineSkillSuggestions,
	parsePorcelain,
	inspectRepoState,
	rankSuggestions,
	advise,
	formatSuggestions,
} = require("../src/core/suggest");

const CLI = path.resolve(__dirname, "..", "bin", "shadibrain.js");

function tmpDir(t, prefix) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function git(cwd, ...args) {
	const r = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		windowsHide: true,
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test User",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test User",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	});
	assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
	return r.stdout;
}

function initTempRepo(t) {
	const dir = tmpDir(t, "sb-suggest-repo-");
	git(dir, "init", "-b", "main");
	fs.writeFileSync(
		path.join(dir, "package.json"),
		JSON.stringify({ name: "demo", scripts: { test: "node --test" } }),
	);
	fs.writeFileSync(path.join(dir, "index.js"), "module.exports = 1;\n");
	git(dir, "add", ".");
	git(dir, "commit", "-m", "init");
	return dir;
}

test("parsePorcelain parses branch tracking, conflicts, staged, unstaged, and untracked counts", () => {
	const out = [
		"## main...origin/main [ahead 3, behind 2]",
		"M  staged-only.js",
		" M unstaged-only.js",
		"MM both.js",
		"UU conflict.js",
		"?? scratch.txt",
		"?? notes.md",
	].join("\n");
	const p = parsePorcelain(out);
	assert.equal(p.branch, "main");
	assert.equal(p.detached, false);
	assert.equal(p.ahead, 3);
	assert.equal(p.behind, 2);
	assert.equal(p.staged, 2);
	assert.equal(p.unstaged, 2);
	assert.equal(p.conflicts, 1);
	assert.equal(p.untracked, 2);
	assert.equal(p.dirty, true);
	assert.equal(p.clean, false);

	const detached = parsePorcelain("## HEAD (no branch)\n");
	assert.equal(detached.branch, "HEAD");
	assert.equal(detached.detached, true);
	assert.equal(detached.clean, true);
});

test("clean repository deterministically ranks check-ledger, run-doctor, and mine-actions", (t) => {
	const repoDir = initTempRepo(t);
	const logsDir = tmpDir(t, "sb-suggest-logs-");

	const r1 = advise({ cwd: repoDir, logsDir, includeBudget: false });
	const r2 = advise({ cwd: repoDir, logsDir, includeBudget: false });

	assert.equal(r1.repo.inRepo, true);
	assert.equal(r1.repo.clean, true);
	assert.deepEqual(
		r1.suggestions.map((s) => s.id),
		["check-ledger", "run-doctor", "mine-actions"],
	);
	assert.deepEqual(r1.suggestions, r2.suggestions);
});

test("dirty repository ranks tests, diff review, and untracked triage above baseline", (t) => {
	const repoDir = initTempRepo(t);
	const logsDir = tmpDir(t, "sb-suggest-logs-");

	fs.writeFileSync(path.join(repoDir, "index.js"), "module.exports = 2;\n");
	fs.writeFileSync(path.join(repoDir, "extra.tmp"), "untracked\n");

	const res = advise({ cwd: repoDir, logsDir, includeBudget: false, limit: 5 });
	assert.equal(res.repo.dirty, true);
	assert.equal(res.repo.unstaged, 1);
	assert.equal(res.repo.untracked, 1);
	assert.deepEqual(
		res.suggestions.map((s) => s.id),
		["run-tests-dirty", "review-diff", "triage-untracked", "run-doctor"],
	);
	assert.equal(res.suggestions[0].command, "npm test");
});

test("staged-only changes rank run-tests-dirty then commit-staged without review-diff", (t) => {
	const repoDir = initTempRepo(t);
	const logsDir = tmpDir(t, "sb-suggest-logs-");

	fs.writeFileSync(path.join(repoDir, "index.js"), "module.exports = 3;\n");
	git(repoDir, "add", "index.js");

	const res = advise({ cwd: repoDir, logsDir, includeBudget: false });
	assert.equal(res.repo.staged, 1);
	assert.equal(res.repo.unstaged, 0);
	assert.deepEqual(
		res.suggestions.map((s) => s.id),
		["run-tests-dirty", "commit-staged", "run-doctor"],
	);
});

test("non-git directory recommends git init ahead of doctor", (t) => {
	const dir = tmpDir(t, "sb-suggest-nogit-");
	const logsDir = tmpDir(t, "sb-suggest-logs-");

	const state = inspectRepoState(dir);
	assert.equal(state.inRepo, false);

	const res = advise({ cwd: dir, logsDir, includeBudget: false });
	assert.deepEqual(
		res.suggestions.map((s) => s.id),
		["init-git", "run-doctor"],
	);
});

test("rankSuggestions prioritizes conflicts, detached HEAD, budget fail, ahead/behind, and mined skills", () => {
	const ranked = rankSuggestions(
		{
			repo: {
				inRepo: true,
				branch: "HEAD",
				detached: true,
				conflicts: 2,
				staged: 0,
				unstaged: 0,
				untracked: 0,
				ahead: 2,
				behind: 1,
				dirty: true,
				clean: false,
				testCommand: "npm test",
			},
			budget: {
				status: "fail",
				alwaysLoadedChars: 24000,
				estAlwaysTokens: 6000,
			},
			mined: {
				total: 30,
				sessions: 3,
				items: [
					{ key: "Read > Edit > Bash:npm", steps: 3, total: 6, sessions: 3 },
				],
			},
		},
		{ limit: 10 },
	);

	assert.deepEqual(
		ranked.map((s) => s.id),
		[
			"resolve-conflicts",
			"detached-head",
			"fix-budget",
			"pull-behind",
			"promote-skill",
			"run-doctor",
		],
	);
});

test("offline action miner combines rotated logs, skips torn lines and monotonous runs, and subsumes sub-sequences", (t) => {
	const logsDir = tmpDir(t, "sb-suggest-mine-");
	const seq = [
		{ tool: "Grep" },
		{ tool: "Read" },
		{ tool: "Edit" },
		{ tool: "Bash", head: "npm" },
	];

	const rotatedLines = ["not-json-torn-line", "{}"];
	for (let rep = 0; rep < 3; rep++) {
		for (const step of seq) {
			rotatedLines.push(JSON.stringify({ session: "s1", ...step }));
		}
		// Monotonous noise that must be ignored
		for (let i = 0; i < 4; i++) {
			rotatedLines.push(JSON.stringify({ session: "s1", tool: "Read" }));
		}
	}

	const activeLines = [];
	for (let rep = 0; rep < 3; rep++) {
		for (const step of seq) {
			activeLines.push(JSON.stringify({ session: "s2", ...step }));
		}
	}

	fs.writeFileSync(
		path.join(logsDir, "actions.jsonl.1"),
		`${rotatedLines.join("\n")}\n`,
	);
	fs.writeFileSync(
		path.join(logsDir, "actions.jsonl"),
		`${activeLines.join("\n")}\n`,
	);

	const { bySession, total } = readActions(logsDir);
	assert.equal(bySession.size, 2);
	assert.equal(total, 36);

	const candidates = countSequences(bySession);
	const picked = pickItems(candidates);
	assert.equal(picked.length, 1);
	assert.equal(picked[0].key, "Grep > Read > Edit > Bash:npm");
	assert.equal(picked[0].steps, 4);
	assert.equal(picked[0].total, 6);
	assert.equal(picked[0].sessions.size, 2);

	const dry = mineSkillSuggestions(logsDir, {
		write: false,
		now: "2026-12-12T00:00:00.000Z",
	});
	assert.equal(dry.written, false);
	assert.equal(fs.existsSync(dry.file), false);
	assert.match(dry.markdown, /6x in 2 sessions: Grep > Read > Edit > Bash:npm/);

	const written = mineSkillSuggestions(logsDir, {
		write: true,
		now: "2026-12-12T00:00:00.000Z",
	});
	assert.equal(written.written, true);
	assert.equal(fs.existsSync(written.file), true);
	assert.equal(fs.readFileSync(written.file, "utf8"), dry.markdown);
});

test("CLI shadibrain suggest runs cleanly in JSON, text, and --mine --write modes", (t) => {
	const repoDir = initTempRepo(t);
	const logsDir = tmpDir(t, "sb-suggest-cli-logs-");

	const lines = [];
	for (const s of ["a", "b"]) {
		for (let i = 0; i < 3; i++) {
			lines.push(JSON.stringify({ session: s, tool: "Read" }));
			lines.push(JSON.stringify({ session: s, tool: "Edit" }));
			lines.push(JSON.stringify({ session: s, tool: "Bash", head: "node" }));
		}
	}
	fs.writeFileSync(
		path.join(logsDir, "actions.jsonl"),
		`${lines.join("\n")}\n`,
	);

	const rJson = spawnSync(
		process.execPath,
		[
			CLI,
			"suggest",
			"--cwd",
			repoDir,
			"--logs",
			logsDir,
			"--no-budget",
			"--json",
		],
		{ encoding: "utf8", windowsHide: true },
	);
	assert.equal(rJson.status, 0, rJson.stderr);
	const parsed = JSON.parse(rJson.stdout);
	assert.equal(parsed.repo.clean, true);
	assert.equal(parsed.suggestions[0].id, "promote-skill");
	assert.match(formatSuggestions(parsed), /Mined repeated sequences/);

	const rMine = spawnSync(
		process.execPath,
		[CLI, "suggest", "--mine", "--write", "--logs", logsDir],
		{ encoding: "utf8", windowsHide: true },
	);
	assert.equal(rMine.status, 0, rMine.stderr);
	assert.match(rMine.stdout, /1 suggestion\(s\) written to/);
	assert.equal(fs.existsSync(path.join(logsDir, "skill-suggestions.md")), true);
});
