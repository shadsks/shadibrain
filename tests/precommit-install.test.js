// Seam tests for shadibrain pre-commit installer: idempotency, husky/lefthook chaining,
// backup & rollback, core.hooksPath scoping, and CLI subcommands. Isolated temp repos only.
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const INSTALL = path.resolve(__dirname, "..", "src", "precommit", "install.js");
const CLI = path.resolve(__dirname, "..", "bin", "shadibrain.js");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sb-precommit-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const GLOBAL_CFG = path.join(TMP, "global.gitconfig");
fs.writeFileSync(GLOBAL_CFG, "[user]\n\tname = t\n\temail = t@example.com\n");
const ENV = {
	...process.env,
	GIT_CONFIG_GLOBAL: GLOBAL_CFG,
	GIT_CONFIG_NOSYSTEM: "1",
};

const run = (cmd, args, cwd, extraEnv = {}) =>
	spawnSync(cmd, args, {
		cwd,
		env: { ...ENV, ...extraEnv },
		encoding: "utf8",
		windowsHide: true,
	});
const git = (cwd, ...args) => run("git", args, cwd);
const direct = (...args) => run(process.execPath, [INSTALL, ...args], TMP);
const cli = (...args) =>
	run(process.execPath, [CLI, "precommit", ...args], TMP);

let repoCounter = 0;
function newRepo() {
	const dir = path.join(TMP, `repo${++repoCounter}`);
	fs.mkdirSync(dir);
	assert.equal(git(dir, "init", "-q").status, 0);
	fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
	git(dir, "add", "a.txt");
	return dir;
}
const commit = (dir, extraEnv = {}) =>
	run("git", ["commit", "-q", "-m", "x"], dir, extraEnv);
const headExists = (dir) =>
	git(dir, "rev-parse", "--verify", "-q", "HEAD").status === 0;
const hookOf = (dir) => path.join(dir, ".git", "hooks", "pre-commit");

test("failing command blocks commit and prints one line with exit status", () => {
	const dir = newRepo();
	const r = direct(dir, "--cmd", "exit 3");
	assert.equal(r.status, 0, r.stderr);
	const c = commit(dir);
	assert.notEqual(c.status, 0);
	assert.equal(headExists(dir), false);
	const lines = c.stderr.split("\n").filter((l) => l.includes("pre-commit"));
	assert.equal(lines.length, 1, c.stderr);
	assert.match(lines[0], /exit 3/);

	// SHADIBRAIN_PRECOMMIT=0 bypasses cleanly when needed
	const bypassed = commit(dir, { SHADIBRAIN_PRECOMMIT: "0" });
	assert.equal(bypassed.status, 0, bypassed.stderr);
	assert.equal(headExists(dir), true);
});

test("passing command allows commit and runs from repo root even from subdirectory", () => {
	const dir = newRepo();
	fs.writeFileSync(path.join(dir, "root-marker"), "");
	fs.mkdirSync(path.join(dir, "sub"));
	assert.equal(direct(dir, "--cmd", "test -f root-marker").status, 0);
	const c = commit(path.join(dir, "sub"));
	assert.equal(c.status, 0, c.stderr);
	assert.equal(headExists(dir), true);
});

test("command with quotes and shell characters runs verbatim", () => {
	const dir = newRepo();
	const cmd = `echo 'it'"'"'s $HOME \`x\`' | grep -q "it's" && test "$(echo 'a b')" = "a b"`;
	assert.equal(direct(dir, "--cmd", cmd).status, 0);
	const c = commit(dir);
	assert.equal(c.status, 0, c.stderr);
});

test("existing foreign hook is not overwritten without --chain, and installing twice is refused", () => {
	const dir = newRepo();
	const foreign = "#!/bin/sh\n# my own hook\nexit 0\n";
	fs.writeFileSync(hookOf(dir), foreign);
	const r = direct(dir, "--cmd", "true");
	assert.notEqual(r.status, 0);
	assert.equal(fs.readFileSync(hookOf(dir), "utf8"), foreign);
	assert.match(r.stderr, /already exists/);
	assert.match(r.stderr, /chain/i);

	const dir2 = newRepo();
	assert.equal(direct(dir2, "--cmd", "true").status, 0);
	const before = fs.readFileSync(hookOf(dir2), "utf8");
	assert.notEqual(direct(dir2, "--cmd", "exit 9").status, 0);
	assert.equal(fs.readFileSync(hookOf(dir2), "utf8"), before);
});

test("husky and lefthook chaining backs up original hook, runs both gates, refuses duplicate chain, and unchains cleanly", () => {
	const dir = newRepo();
	fs.mkdirSync(path.join(dir, ".husky"), { recursive: true });
	const huskyHook =
		'#!/bin/sh\n# husky pre-commit\necho "husky-ran" > husky.marker\nexit 0\n';
	fs.writeFileSync(hookOf(dir), huskyHook);

	// Chain with --chain: backs up pre-change bytes and detects husky
	const res = cli("install", dir, "--cmd", "exit 4", "--chain", "--json");
	assert.equal(res.status, 0, res.stderr);
	const parsed = JSON.parse(res.stdout);
	assert.equal(parsed.chained, true);
	assert.equal(parsed.manager, "husky");
	assert.equal(fs.readFileSync(parsed.backupFile, "utf8"), huskyHook);

	// Both husky body AND shadibrain gate execute (husky marker created, then commit blocked by exit 4)
	const blocked = commit(dir);
	assert.notEqual(blocked.status, 0);
	assert.equal(fs.existsSync(path.join(dir, "husky.marker")), true);

	// Duplicate chain refused idempotently
	const dup = cli("install", dir, "--cmd", "true", "--chain");
	assert.notEqual(dup.status, 0);
	assert.match(dup.stderr, /already installed/i);

	// Check reports chained status with exit 0
	const chk = cli("check", dir, "--json");
	assert.equal(chk.status, 0, chk.stderr);
	const chkJson = JSON.parse(chk.stdout);
	assert.equal(chkJson.chained, true);
	assert.equal(chkJson.manager, "husky");
	assert.equal(chkJson.command, "exit 4");

	// Uninstall removes ONLY shadibrain chain block, restoring husky hook verbatim
	const un = cli("uninstall", dir, "--json");
	assert.equal(un.status, 0, un.stderr);
	assert.equal(JSON.parse(un.stdout).action, "unchain");
	assert.equal(fs.readFileSync(hookOf(dir), "utf8"), huskyHook);
	assert.equal(commit(dir).status, 0);
});

test("respects repo-level core.hooksPath and refuses global core.hooksPath", () => {
	const dir = newRepo();
	git(dir, "config", "core.hooksPath", ".githooks");
	const r = direct(dir, "--cmd", "exit 1");
	assert.equal(r.status, 0, r.stderr);
	assert.equal(fs.existsSync(path.join(dir, ".githooks", "pre-commit")), true);
	assert.equal(fs.existsSync(hookOf(dir)), false);
	assert.notEqual(commit(dir).status, 0);

	const dir2 = newRepo();
	const shared = path.join(TMP, "shared-hooks");
	fs.mkdirSync(shared);
	const cfg = path.join(TMP, "with-hookspath.gitconfig");
	fs.writeFileSync(
		cfg,
		`[core]\n\thooksPath = ${shared.replace(/\\/g, "/")}\n`,
	);
	const r2 = run(process.execPath, [INSTALL, dir2, "--cmd", "true"], TMP, {
		GIT_CONFIG_GLOBAL: cfg,
	});
	assert.notEqual(r2.status, 0);
	assert.match(r2.stderr, /hooksPath/);
	assert.deepEqual(fs.readdirSync(shared), []);
});

test("missing --cmd, non-git dir, foreign uninstall refusal, and no-op uninstall behave safely", () => {
	const dir = newRepo();
	for (const args of [[dir], [dir, "--cmd"], [dir, "--cmd", "   "]]) {
		const r = direct(...args);
		assert.notEqual(r.status, 0);
		assert.match(r.stderr, /--cmd/);
	}
	assert.equal(fs.existsSync(hookOf(dir)), false);

	const plain = path.join(TMP, "plain-not-git");
	fs.mkdirSync(plain);
	assert.notEqual(direct(plain, "--cmd", "true").status, 0);

	// Uninstall with no hook is harmless no-op
	const noop = cli("uninstall", dir);
	assert.equal(noop.status, 0);
	assert.match(noop.stdout, /no pre-commit hook/i);

	// Foreign hook left untouched on uninstall
	const foreign = "#!/bin/sh\nexit 0\n";
	fs.writeFileSync(hookOf(dir), foreign);
	assert.notEqual(cli("uninstall", dir).status, 0);
	assert.equal(fs.readFileSync(hookOf(dir), "utf8"), foreign);
});

test("CLI shadibrain precommit install, check, and uninstall work end to end", () => {
	const dir = newRepo();
	assert.equal(cli("check", dir).status, 1);
	assert.equal(cli("install", dir, "--cmd", "exit 1").status, 0);
	assert.equal(cli("check", dir).status, 0);
	assert.notEqual(commit(dir).status, 0);
	assert.equal(cli("uninstall", dir).status, 0);
	assert.equal(fs.existsSync(hookOf(dir)), false);
	assert.equal(commit(dir).status, 0);
});
