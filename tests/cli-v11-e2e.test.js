// End-to-end CLI workflow smoke suite covering all shadibrain v1.1 commands
// plus T12 red/green/baseline deterministic verification fixture checks.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const REPO_ROOT = path.resolve(__dirname, "..");
const CLI = path.join(REPO_ROOT, "bin", "shadibrain.js");
const PKG = require("../package.json");

function tmpDir(t, prefix) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function runCli(args, opts = {}) {
	return spawnSync(process.execPath, [CLI, ...args], {
		encoding: "utf8",
		windowsHide: true,
		cwd: opts.cwd || REPO_ROOT,
		env: { ...process.env, ...(opts.env || {}) },
	});
}

function initGitRepo(t) {
	const dir = tmpDir(t, "sb-v11-repo-");
	const cfg = path.join(dir, ".test-gitconfig");
	fs.writeFileSync(cfg, "[user]\n\tname = e2e\n\temail = e2e@example.com\n");
	const gitEnv = {
		...process.env,
		GIT_CONFIG_GLOBAL: cfg,
		GIT_CONFIG_NOSYSTEM: "1",
	};
	const git = (...a) =>
		spawnSync("git", a, {
			cwd: dir,
			env: gitEnv,
			encoding: "utf8",
			windowsHide: true,
		});
	assert.equal(git("init", "-q", "-b", "main").status, 0);
	fs.writeFileSync(
		path.join(dir, "package.json"),
		JSON.stringify({ name: "v11-smoke", scripts: { test: "node -e 0" } }),
	);
	fs.writeFileSync(
		path.join(dir, "a.js"),
		"function helperA() { return 1; }\nmodule.exports = { helperA };\n",
	);
	fs.writeFileSync(
		path.join(dir, "b.js"),
		'const { helperA } = require("./a");\nfunction entryB() { return helperA(); }\nmodule.exports = { entryB };\n',
	);
	fs.writeFileSync(
		path.join(dir, ".gitignore"),
		".test-gitconfig\ngraphify-out/\n",
	);
	assert.equal(
		git("add", "package.json", "a.js", "b.js", ".gitignore").status,
		0,
	);
	assert.equal(git("commit", "-q", "-m", "init").status, 0);
	return { dir, gitEnv };
}

test("CLI --version and --help advertise all v1.1 commands", () => {
	const v = runCli(["--version"]);
	assert.equal(v.status, 0, v.stderr);
	assert.equal(v.stdout.trim(), PKG.version);

	const h = runCli(["--help"]);
	assert.equal(h.status, 0, h.stderr);
	for (const cmd of [
		"init",
		"doctor",
		"budget",
		"statusline",
		"suggest",
		"pm-manual",
		"graph",
		"refine",
		"precommit",
		"bench",
		"check-bash",
		"boost",
		"mcp",
		"route",
		"ledger",
	]) {
		assert.match(
			h.stdout,
			new RegExp(`\\b${cmd}\\b`),
			`missing ${cmd} in help`,
		);
	}
});

test("v1.1 core telemetry & lifecycle commands: init dry-run, budget, doctor, statusline, route, check-bash, ledger", (t) => {
	const home = tmpDir(t, "sb-v11-home-");
	const claudeDir = path.join(home, "claude");
	const sbHome = path.join(home, "shadibrain");
	fs.mkdirSync(claudeDir, { recursive: true });
	fs.writeFileSync(path.join(claudeDir, "settings.json"), "{}\n");
	const env = {
		CLAUDE_CONFIG_DIR: claudeDir,
		SHADIBRAIN_HOME: sbHome,
	};

	const initRes = runCli(
		[
			"init",
			"--profile",
			"standard",
			"--session-capture",
			"--claude-dir",
			claudeDir,
			"--dry-run",
			"--yes",
		],
		{ env },
	);
	assert.equal(initRes.status, 0, initRes.stderr);
	const initJson = JSON.parse(initRes.stdout);
	assert.equal(initJson.config.memory.sessionCapture, true);
	assert.ok(initJson.settingsPreview.hooks.SessionEnd);

	const bud = runCli(["budget", "--claude-dir", claudeDir, "--json"], { env });
	assert.equal(bud.status, 0, bud.stderr);
	assert.equal(typeof JSON.parse(bud.stdout).estAlwaysTokens, "number");

	const doc = runCli(["doctor", "--claude-dir", claudeDir, "--json"], { env });
	assert.equal(doc.status, 0, doc.stderr);
	assert.equal(JSON.parse(doc.stdout).ok, true);

	const sl = runCli(["statusline", "--claude-dir", claudeDir, "--json"], {
		env,
	});
	assert.equal(sl.status, 0, sl.stderr);
	assert.equal(JSON.parse(sl.stdout).profile, "standard");

	const rt = runCli(["route", "build", "--json"], { env });
	assert.equal(rt.status, 0, rt.stderr);
	assert.equal(JSON.parse(rt.stdout).taskClass, "build");

	const deny = runCli(["check-bash", "rm -rf /"], { env });
	assert.equal(deny.status, 2);
	assert.match(deny.stdout, /^DENY:/);

	const allow = runCli(["check-bash", "npm test"], { env });
	assert.equal(allow.status, 0);
	assert.equal(allow.stdout.trim(), "ALLOW");

	const setL = runCli(["ledger", "set", "T1", "done", "v1.1 smoke"], { env });
	assert.equal(setL.status, 0, setL.stderr);
	const listL = runCli(["ledger", "list"], { env });
	assert.equal(listL.status, 0, listL.stderr);
	assert.match(listL.stdout, /T1/);
});

test("v1.1 workflow commands: suggest, pm-manual, graph, refine, and precommit end to end", (t) => {
	const { dir, gitEnv } = initGitRepo(t);
	const scratch = tmpDir(t, "sb-v11-scratch-");
	const env = {
		...gitEnv,
		SHADIBRAIN_HOME: path.join(scratch, "sb-home"),
		SHADIBRAIN_REFINE_ROOT: path.join(scratch, "refine"),
		CLAUDE_CODE_SESSION_ID: "v11-e2e",
	};

	// 1. suggest on clean repo
	const sug = runCli(["suggest", "--cwd", dir, "--no-budget", "--json"], {
		env,
	});
	assert.equal(sug.status, 0, sug.stderr);
	assert.equal(JSON.parse(sug.stdout).repo.clean, true);

	// 2. pm-manual check -> apply -> check
	const pluginsDir = path.join(scratch, "plugins");
	const skillFile = path.join(
		pluginsDir,
		"cache",
		"pm-skills",
		"pack",
		"1.0.0",
		"SKILL.md",
	);
	fs.mkdirSync(path.dirname(skillFile), { recursive: true });
	fs.writeFileSync(skillFile, "---\nname: demo\n---\n# Demo\n");
	assert.equal(
		runCli(["pm-manual", "--check", "--json", pluginsDir], { env }).status,
		1,
	);
	assert.equal(runCli(["pm-manual", "--json", pluginsDir], { env }).status, 0);
	assert.equal(
		runCli(["pm-manual", "--check", "--json", pluginsDir], { env }).status,
		0,
	);

	// 3. graph build -> incremental update -> query -> path -> explain
	const gBuild = runCli(["graph", "build", "--cwd", dir, "--json"], { env });
	assert.equal(gBuild.status, 0, gBuild.stderr);
	assert.equal(JSON.parse(gBuild.stdout).stats.files, 2);

	const gUpd = runCli(["graph", "update", "--cwd", dir, "--json"], { env });
	assert.equal(gUpd.status, 0, gUpd.stderr);
	assert.equal(JSON.parse(gUpd.stdout).stats.reused, 2);

	const gPath = runCli(
		["graph", "path", "entryB", "helperA", "--cwd", dir, "--json"],
		{ env },
	);
	assert.equal(gPath.status, 0, gPath.stderr);
	assert.equal(JSON.parse(gPath.stdout).hops, 1);

	// 4. refine dry-run -> apply -> promote -> show -> rollback
	const pFile = path.join(scratch, "proposal.json");
	fs.writeFileSync(
		pFile,
		JSON.stringify({
			summary: "v1.1 smoke lesson",
			evidence: ["README.md:1"],
			edits: [
				{
					action: "create",
					kind: "prompt",
					id: "smoke-rule",
					title: "Smoke rule",
					content: "Verify commands before reporting done.",
				},
			],
		}),
	);
	assert.equal(
		runCli(["refine", "apply", pFile, "--dry-run"], { env }).status,
		0,
	);
	const applied = runCli(["refine", "apply", pFile, "--dedupe"], { env });
	assert.equal(applied.status, 0, applied.stderr);
	const rid = /rid (\S+)/.exec(applied.stdout)[1];
	assert.equal(
		runCli(["refine", "promote", "smoke-rule", "--go", "go: ship"], { env })
			.status,
		0,
	);
	assert.equal(
		runCli(["refine", "show", "smoke-rule"], { env }).stdout.trim(),
		"Verify commands before reporting done.",
	);
	assert.equal(runCli(["refine", "rollback", rid], { env }).status, 0);

	// 5. precommit install -> check -> uninstall
	assert.equal(
		runCli(["precommit", "install", dir, "--cmd", "true", "--json"], { env })
			.status,
		0,
	);
	assert.equal(
		runCli(["precommit", "check", dir, "--json"], { env }).status,
		0,
	);
	assert.equal(
		runCli(["precommit", "uninstall", dir, "--json"], { env }).status,
		0,
	);
});

test("T12 deterministic red/green/baseline verification fixtures encode valid red->green proof", () => {
	const fxDir = path.join(REPO_ROOT, "tests", "fixtures");
	const base = fs.readFileSync(path.join(fxDir, "t12-baseline.txt"), "utf8");
	const red = fs.readFileSync(path.join(fxDir, "t12-red.txt"), "utf8");
	const green = fs.readFileSync(path.join(fxDir, "t12-green.txt"), "utf8");

	assert.match(base, /ℹ tests 114\r?\nℹ suites 0\r?\nℹ pass 114\r?\nℹ fail 0/);
	assert.match(red, /ℹ tests 1\r?\nℹ suites 0\r?\nℹ pass 0\r?\nℹ fail 1/);
	assert.match(red, /AssertionError \[ERR_ASSERTION\]/);
	assert.match(green, /ℹ tests 115\r?\nℹ suites 0\r?\nℹ pass 115\r?\nℹ fail 0/);
	assert.match(
		green,
		/✔ go gate: a T3 Code delegated-task report neither closes nor opens/,
	);
});
