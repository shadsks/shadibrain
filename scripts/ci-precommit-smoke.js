#!/usr/bin/env node

// CI smoke test: install, check, and uninstall the shadibrain pre-commit gate
// on an isolated throwaway git repo with an empty global git config.
// Kept as a standalone file so the workflow YAML stays free of inline JS
// (an inline `node -e` with "failed: " broke YAML parsing in v1.1.0).

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const CLI = path.resolve(__dirname, "..", "bin", "shadibrain.js");

function main() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-ci-pc-"));
	const cfg = path.join(dir, "empty.gitconfig");
	fs.writeFileSync(cfg, "");
	const env = {
		...process.env,
		GIT_CONFIG_GLOBAL: cfg,
		GIT_CONFIG_NOSYSTEM: "1",
	};

	const run = (cmd, args) => {
		const r = spawnSync(cmd, args, { cwd: dir, env, encoding: "utf8" });
		if (r.status !== 0) {
			throw new Error(
				`${cmd} ${args.join(" ")} exited ${r.status}\n${r.stdout}\n${r.stderr}`,
			);
		}
		return r;
	};

	try {
		run("git", ["init", "-q", "--template="]);
		run(process.execPath, [CLI, "precommit", "install", dir, "--cmd", "true"]);
		run(process.execPath, [CLI, "precommit", "check", dir]);
		run(process.execPath, [CLI, "precommit", "uninstall", dir]);
		console.log("precommit CI smoke OK");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

try {
	main();
} catch (err) {
	console.error(`precommit CI smoke FAILED: ${err.message}`);
	process.exitCode = 1;
}
