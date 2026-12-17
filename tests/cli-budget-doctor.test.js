const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const CLI = path.join(__dirname, "..", "bin", "shadibrain.js");
const { upsertEntry, formatInject } = require("../src/memory/ledger");
const { PROFILES, deepMerge, loadConfig } = require("../src/core/config");

function runCli(args, env = {}) {
	return spawnSync(process.execPath, [CLI, ...args], {
		encoding: "utf8",
		env: { ...process.env, ...env },
	});
}

test("CLI init dry-run previews config without modifying filesystem", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shadibrain-dry-"));
	try {
		const r = runCli(
			[
				"init",
				"--profile",
				"standard",
				"--dry-run",
				"--yes",
				"--claude-dir",
				tmp,
			],
			{
				SHADIBRAIN_HOME: path.join(tmp, "shadibrain"),
			},
		);
		assert.strictEqual(r.status, 0);
		const out = JSON.parse(r.stdout);
		assert.strictEqual(out.dryRun, true);
		assert.strictEqual(out.profile, "standard");
		assert.strictEqual(fs.existsSync(path.join(tmp, "settings.json")), false);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("CLI init installs, creates backup, preserves existing user hooks, and cleanly uninstalls", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shadibrain-install-"));
	const sbHome = path.join(tmp, "shadibrain");
	try {
		const settingsPath = path.join(tmp, "settings.json");
		fs.writeFileSync(
			settingsPath,
			JSON.stringify(
				{
					hooks: {
						PreToolUse: [
							{
								matcher: "CustomTool",
								hooks: [{ type: "command", command: "echo user-hook" }],
							},
						],
					},
					mcpServers: {
						"user-custom-mcp": { command: "node", args: ["custom.js"] },
					},
				},
				null,
				2,
			),
		);

		const rInstall = runCli(
			[
				"init",
				"--profile",
				"standard",
				"--preset",
				"concise-ste",
				"--yes",
				"--claude-dir",
				tmp,
			],
			{
				SHADIBRAIN_HOME: sbHome,
				CLAUDE_CONFIG_DIR: tmp,
			},
		);
		assert.strictEqual(rInstall.status, 0, rInstall.stderr);

		const installed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
		// Preserves existing user hook & MCP server
		assert.ok(JSON.stringify(installed.hooks.PreToolUse).includes("user-hook"));
		assert.ok(installed.mcpServers["user-custom-mcp"]);
		// Wires shadibrain hooks & MCP server to permanent self-contained app dir
		assert.ok(
			JSON.stringify(installed.hooks.PreToolUse).includes("shadibrain"),
		);
		assert.ok(installed.mcpServers["shadibrain-boosters"]);
		assert.ok(
			fs.existsSync(path.join(sbHome, "app", "src", "guards", "bash-guard.js")),
		);
		assert.ok(
			fs.existsSync(path.join(sbHome, "app", "boosters", "sb_mcp_server.py")),
		);
		// Backup file created
		const backups = fs
			.readdirSync(tmp)
			.filter((f) => f.includes("shadibrain-backup"));
		assert.ok(backups.length >= 1);

		// Doctor & Budget run cleanly against isolated dir
		const rDoc = runCli(["doctor", "--json", "--claude-dir", tmp], {
			SHADIBRAIN_HOME: sbHome,
			CLAUDE_CONFIG_DIR: tmp,
		});
		assert.strictEqual(rDoc.status, 0);
		const doc = JSON.parse(rDoc.stdout);
		assert.strictEqual(doc.ok, true);
		assert.strictEqual(doc.cache.stable, true);
		assert.ok(doc.activePresets.includes("conciseSte"));

		// Uninstall removes only shadibrain entries
		const rUn = runCli(["init", "--uninstall", "--claude-dir", tmp], {
			SHADIBRAIN_HOME: sbHome,
			CLAUDE_CONFIG_DIR: tmp,
		});
		assert.strictEqual(rUn.status, 0);
		const after = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
		assert.ok(JSON.stringify(after.hooks.PreToolUse).includes("user-hook"));
		assert.ok(!JSON.stringify(after.hooks).includes("shadibrain"));
		assert.ok(after.mcpServers["user-custom-mcp"]);
		assert.strictEqual(after.mcpServers["shadibrain-boosters"], undefined);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("removed preset design-unslop warns without enabling presets and stored config key is ignored", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shadibrain-removed-"));
	try {
		const r = runCli(
			[
				"init",
				"--profile",
				"standard",
				"--preset",
				"design-unslop",
				"--dry-run",
				"--yes",
				"--claude-dir",
				tmp,
			],
			{
				SHADIBRAIN_HOME: path.join(tmp, "shadibrain"),
			},
		);
		assert.strictEqual(r.status, 0);
		assert.match(r.stderr, /design-unslop.*removed/i);
		const out = JSON.parse(r.stdout);
		assert.strictEqual(out.config.presets.conciseSte, false);
		assert.strictEqual(out.config.presets.noEmDash, false);
		assert.strictEqual(out.config.presets.obsidianVault, false);
		assert.strictEqual(
			Object.hasOwn(out.config.presets, "designUnslop"),
			false,
		);

		const cfgPath = path.join(tmp, "legacy.json");
		fs.writeFileSync(
			cfgPath,
			JSON.stringify({ profile: "standard", presets: { designUnslop: true } }),
		);
		const loaded = loadConfig(cfgPath);
		assert.strictEqual(Object.hasOwn(loaded.presets, "designUnslop"), false);
		assert.strictEqual(loaded.presets.conciseSte, false);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("CLI route and check-bash subcommands work", () => {
	const rRoute = runCli(["route", "plan", "--json"]);
	assert.strictEqual(rRoute.status, 0);
	const route = JSON.parse(rRoute.stdout);
	assert.strictEqual(route.selected.model, "opus");

	const rDeny = runCli(["check-bash", "rm -rf /"]);
	assert.strictEqual(rDeny.status, 2);
	assert.match(rDeny.stdout, /DENY/);

	const rAllow = runCli(["check-bash", "git push --force-with-lease"]);
	assert.strictEqual(rAllow.status, 0);
	assert.match(rAllow.stdout, /ALLOW/);
});

test("Task ledger redacts secrets and respects bounded inject cap", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shadibrain-ledger-"));
	try {
		const cfg = deepMerge(PROFILES.full, {
			memory: { ledgerDir: tmp },
			budgets: { ledgerInjectCapChars: 240 },
		});
		upsertEntry(
			tmp,
			"T1",
			"done",
			"Rotated token " +
				["ghp", "_1234567890abcdef1234567890abcdef1234"].join(""),
			cfg,
		);
		upsertEntry(tmp, "T2", "in-progress", "x".repeat(300), cfg);
		const out = JSON.parse(formatInject(tmp, cfg));
		const ctx = out.hookSpecificOutput.additionalContext;
		assert.ok(ctx.includes("[REDACTED]"));
		assert.ok(ctx.length <= 240);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});
