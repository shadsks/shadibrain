#!/usr/bin/env node
// shadibrain opt-in git pre-commit gate installer (`src/precommit/install.js`).
// Installs a self-contained POSIX sh pre-commit hook for ONE repository.
// Respects repo-local core.hooksPath, refuses global/system core.hooksPath,
// never overwrites an existing foreign hook unless explicit chaining is requested,
// and verifies the marker before uninstalling. Zero runtime dependencies.

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { atomicWrite } = require("../core/lib");

const MARKER =
	"# shadibrain-precommit v1: written by shadibrain/precommit/install.js";
const CHAIN_START = "# >>> shadibrain-precommit-chain >>>";
const CHAIN_END = "# <<< shadibrain-precommit-chain <<<";
const USAGE =
	'usage: shadibrain precommit install <repoPath> --cmd "<test command>" [--chain]\n' +
	"       shadibrain precommit uninstall <repoPath>\n" +
	"       shadibrain precommit check <repoPath>";

class PrecommitError extends Error {
	constructor(message, exitCode = 1) {
		super(message);
		this.exitCode = exitCode;
	}
}

function fail(msg, code = 1) {
	throw new PrecommitError(msg, code);
}

function git(cwd, ...args) {
	const r = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		windowsHide: true,
	});
	if (r.error) fail(`git is not available: ${r.error.message}`);
	return r;
}

// Single-quote a string for POSIX sh: close, escape, reopen around each single quote.
function shQuote(s) {
	return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function hookText(cmd) {
	return [
		"#!/bin/sh",
		MARKER,
		"# Remove with: shadibrain precommit uninstall <repoPath>",
		'[ "${SHADIBRAIN_PRECOMMIT:-1}" = "0" ] && exit 0',
		`CMD=${shQuote(cmd)}`,
		"root=$(git rev-parse --show-toplevel) || exit 1",
		'cd "$root" || exit 1',
		'(eval "$CMD")',
		"status=$?",
		'if [ "$status" -ne 0 ]; then',
		"  printf '%s\\n' \"pre-commit: test command failed (exit $status), commit blocked: $CMD\" >&2",
		"fi",
		"exit $status",
		"",
	].join("\n");
}

function isOurs(text) {
	return String(text || "").split(/\r?\n/)[1] === MARKER;
}

function hasChainBlock(text) {
	const raw = String(text || "");
	return raw.includes(CHAIN_START) && raw.includes(CHAIN_END);
}

function detectHookManager(root, hookFile, text) {
	const lower = `${hookFile}\n${text || ""}`.toLowerCase();
	if (lower.includes("husky") || fs.existsSync(path.join(root, ".husky"))) {
		return "husky";
	}
	if (
		lower.includes("lefthook") ||
		fs.existsSync(path.join(root, "lefthook.yml")) ||
		fs.existsSync(path.join(root, ".lefthook.yml"))
	) {
		return "lefthook";
	}
	if (
		lower.includes("pre-commit.com") ||
		fs.existsSync(path.join(root, ".pre-commit-config.yaml"))
	) {
		return "pre-commit-framework";
	}
	return text ? "custom" : null;
}

function chainBlock(cmd) {
	return [
		CHAIN_START,
		'if [ "${SHADIBRAIN_PRECOMMIT:-1}" != "0" ]; then',
		`  SHADIBRAIN_CMD=${shQuote(cmd)}`,
		'  (cd "$(git rev-parse --show-toplevel)" && eval "$SHADIBRAIN_CMD")',
		"  sb_status=$?",
		'  if [ "$sb_status" -ne 0 ]; then',
		"    printf '%s\\n' \"pre-commit: test command failed (exit $sb_status), commit blocked: $SHADIBRAIN_CMD\" >&2",
		"    exit $sb_status",
		"  fi",
		"fi",
		CHAIN_END,
	].join("\n");
}

function injectChain(existingText, cmd) {
	const normalized = String(existingText || "").replace(/\r\n/g, "\n");
	const block = chainBlock(cmd);
	const exitRe = /^([ \t]*exit[ \t]+0[ \t]*(?:#.*)?)$/m;
	const lines = normalized.split("\n");
	// Insert right before a trailing `exit 0` if present at the bottom of the hook
	let lastNonEmpty = lines.length - 1;
	while (lastNonEmpty >= 0 && !lines[lastNonEmpty].trim()) lastNonEmpty--;
	if (lastNonEmpty >= 0 && exitRe.test(lines[lastNonEmpty])) {
		const before = lines.slice(0, lastNonEmpty).join("\n");
		const tail = lines.slice(lastNonEmpty).join("\n");
		const sep = before.endsWith("\n") || !before ? "" : "\n";
		return `${before}${sep}\n${block}\n\n${tail}${tail.endsWith("\n") ? "" : "\n"}`;
	}
	const sep = normalized.endsWith("\n") || !normalized ? "" : "\n";
	return `${normalized}${sep}\n${block}\n`;
}

function stripChain(existingText) {
	const raw = String(existingText || "").replace(/\r\n/g, "\n");
	const startIdx = raw.indexOf(CHAIN_START);
	const endIdx = raw.indexOf(CHAIN_END);
	if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) return null;
	const afterEnd = endIdx + CHAIN_END.length;
	const before = raw.slice(0, startIdx).replace(/\n+$/, "\n");
	const after = raw.slice(afterEnd).replace(/^\n+/, "");
	const combined = after ? `${before}${after}` : before;
	return combined.endsWith("\n") ? combined : `${combined}\n`;
}

function extractCommand(text) {
	const raw = String(text || "");
	const m = /^(?:[ \t]*)(?:SHADIBRAIN_)?CMD='((?:[^']|'\\'')*)'$/m.exec(raw);
	return m ? m[1].replace(/'\\''/g, "'") : null;
}

function hooksDir(repoPath) {
	const resolved = path.resolve(repoPath || process.cwd());
	if (!fs.existsSync(resolved)) fail(`path does not exist: ${resolved}`);
	const top = git(resolved, "rev-parse", "--show-toplevel");
	if (top.status !== 0) fail(`not a git work tree: ${resolved}`);
	const root = top.stdout.trim();
	const cfg = git(root, "config", "--show-scope", "--get", "core.hooksPath");
	const scope = cfg.status === 0 ? cfg.stdout.split(/\s/)[0] : "";
	if (scope === "global" || scope === "system") {
		const target = cfg.stdout.trim().split(/\s+/).slice(1).join(" ");
		fail(
			`core.hooksPath is set at ${scope} scope (${target}).\n` +
				"A hook there would run in every repo, not just this one. Set core.hooksPath for this repo only, or unset it, then retry.",
		);
	}
	const p = git(root, "rev-parse", "--git-path", "hooks");
	if (p.status !== 0) fail(`cannot find the hooks dir: ${p.stderr.trim()}`);
	return { root, dir: path.resolve(root, p.stdout.trim()) };
}

function chainHelp(file, cmd) {
	return (
		`A pre-commit hook already exists: ${file}\n` +
		"Not overwritten. To chain the test command, add this line before its final exit (or re-run with --chain):\n" +
		`  (cd "$(git rev-parse --show-toplevel)" && ${cmd}) || { echo "pre-commit: test command failed, commit blocked" >&2; exit 1; }`
	);
}

function checkHook(repoPath) {
	const { root, dir } = hooksDir(repoPath);
	const file = path.join(dir, "pre-commit");
	if (!fs.existsSync(file)) {
		return {
			root,
			hooksDir: dir,
			hookFile: file,
			installed: false,
			ours: false,
			chained: false,
			foreign: false,
			manager: detectHookManager(root, file, ""),
			command: null,
		};
	}
	const text = fs.readFileSync(file, "utf8");
	const ours = isOurs(text);
	const chained = !ours && hasChainBlock(text);
	return {
		root,
		hooksDir: dir,
		hookFile: file,
		installed: true,
		ours,
		chained,
		foreign: !ours && !chained,
		manager: ours ? "shadibrain" : detectHookManager(root, file, text),
		command: ours || chained ? extractCommand(text) : null,
	};
}

function installHook(repoPath, cmd, opts = {}) {
	if (typeof cmd !== "string" || !cmd.trim()) {
		fail(`--cmd is required (the repo's test command).\n${USAGE}`, 2);
	}
	if (/[\r\n]/.test(cmd)) fail("--cmd must be one line.", 2);
	const { root, dir } = hooksDir(repoPath);
	const file = path.join(dir, "pre-commit");
	fs.mkdirSync(dir, { recursive: true });
	try {
		// 'wx' fails atomically if any file or symlink exists, preventing race overwrites.
		fs.writeFileSync(file, hookText(cmd), { flag: "wx", mode: 0o755 });
		return {
			action: "install",
			chained: false,
			root,
			hookFile: file,
			command: cmd,
		};
	} catch (e) {
		if (e.code !== "EEXIST") fail(`cannot write ${file}: ${e.message}`);
	}

	const existing = fs.readFileSync(file, "utf8");
	if (!opts.chain) fail(chainHelp(file, cmd));
	if (isOurs(existing) || hasChainBlock(existing)) {
		fail(
			`shadibrain pre-commit gate is already installed in ${file}. Run uninstall first to replace it.`,
		);
	}

	const manager = detectHookManager(root, file, existing);
	const backupFile = `${file}.bak-shadibrain`;
	fs.copyFileSync(file, backupFile);
	const chainedText = injectChain(existing, cmd);
	atomicWrite(file, chainedText);
	try {
		fs.chmodSync(file, 0o755);
	} catch {
		// Best-effort on Windows filesystems
	}
	return {
		action: "chain",
		chained: true,
		manager,
		backupFile,
		root,
		hookFile: file,
		command: cmd,
	};
}

function uninstallHook(repoPath) {
	const { root, dir } = hooksDir(repoPath);
	const file = path.join(dir, "pre-commit");
	let text;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (e) {
		if (e.code === "ENOENT") {
			return { action: "noop", root, hookFile: file, removed: false };
		}
		fail(`cannot read ${file}: ${e.message}`);
	}
	if (hasChainBlock(text)) {
		const restored = stripChain(text);
		atomicWrite(file, restored);
		return {
			action: "unchain",
			chained: true,
			root,
			hookFile: file,
			removed: true,
		};
	}
	if (!isOurs(text)) {
		fail(
			`${file} was not written by this tool (marker missing). Left in place.`,
		);
	}
	fs.unlinkSync(file);
	return {
		action: "uninstall",
		chained: false,
		root,
		hookFile: file,
		removed: true,
	};
}

function parseCliArgs(argv) {
	const a = { _: [] };
	for (let i = 0; i < argv.length; i++) {
		const t = argv[i];
		if (t === "--uninstall") a.uninstall = true;
		else if (t === "--check") a.check = true;
		else if (t === "--chain") a.chain = true;
		else if (t === "--json") a.json = true;
		else if (t === "--cmd") a.cmd = argv[++i];
		else if (t.startsWith("--")) fail(`unknown option: ${t}\n${USAGE}`, 2);
		else a._.push(t);
	}
	return a;
}

function runCli(argv = process.argv.slice(2)) {
	const a = parseCliArgs(argv);
	if (a._.length !== 1) fail(USAGE, 2);
	if (a.uninstall && a.cmd !== undefined) {
		fail("use either --cmd or --uninstall, not both.", 2);
	}
	if (a.check) {
		const res = checkHook(a._[0]);
		console.log(
			a.json
				? JSON.stringify(res, null, 2)
				: res.ours || res.chained
					? `installed (${res.chained ? `chained with ${res.manager}` : "standalone"}): ${res.hookFile} (command: ${res.command})`
					: res.foreign
						? `foreign ${res.manager || "custom"} hook present: ${res.hookFile} (use --chain to append)`
						: `not installed (${res.hookFile})`,
		);
		return res.ours || res.chained ? 0 : 1;
	}
	if (a.uninstall) {
		const res = uninstallHook(a._[0]);
		console.log(
			a.json
				? JSON.stringify(res, null, 2)
				: res.removed
					? res.chained
						? `removed shadibrain chain block from ${res.hookFile} (existing hook preserved)`
						: `removed: ${res.hookFile}`
					: `no pre-commit hook at ${res.hookFile}, nothing to remove`,
		);
		return 0;
	}
	const res = installHook(a._[0], a.cmd, { chain: Boolean(a.chain) });
	console.log(
		a.json
			? JSON.stringify(res, null, 2)
			: res.chained
				? `chained into existing ${res.manager} hook: ${res.hookFile}\nbackup: ${res.backupFile}\ncommand: ${res.command}`
				: `installed: ${res.hookFile}\ncommand: ${res.command}\nBlocks a commit when the command fails. Skip once: git commit --no-verify. Remove: --uninstall.`,
	);
	return 0;
}

if (require.main === module) {
	try {
		process.exitCode = runCli();
	} catch (e) {
		if (!(e instanceof PrecommitError)) throw e;
		process.stderr.write(`${e.message}\n`);
		process.exitCode = e.exitCode || 1;
	}
}

module.exports = {
	MARKER,
	CHAIN_START,
	CHAIN_END,
	PrecommitError,
	shQuote,
	hookText,
	isOurs,
	hasChainBlock,
	detectHookManager,
	chainBlock,
	injectChain,
	stripChain,
	extractCommand,
	hooksDir,
	chainHelp,
	checkHook,
	installHook,
	uninstallHook,
	runCli,
};
