#!/usr/bin/env node

// shadibrain Interactive & Flag-Driven Claude Code Installer / Uninstaller.
// Safely wires modular profiles (minimal | standard | full) and opt-in presets into
// ~/.claude/settings.json (or $CLAUDE_CONFIG_DIR/settings.json) with automatic timestamped
// backups, idempotent hook tagging, dry-run preview, and clean --uninstall rollback.

const fs = require("fs");
const path = require("path");
const readline = require("readline");
const {
	PROFILES,
	claudeDir,
	shadibrainHome,
	defaultConfigPath,
	deepMerge,
} = require("./config");
const { atomicWrite } = require("./lib");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const MARKER = "shadibrain";

function quotePath(p) {
	const norm = p.replace(/\\/g, "/");
	return /\s/.test(norm) ? `"${norm}"` : norm;
}

function syncRuntimePackage(targetDir) {
	fs.rmSync(targetDir, { recursive: true, force: true });
	fs.mkdirSync(targetDir, { recursive: true });
	for (const entry of [
		"src",
		"boosters",
		"presets",
		"package.json",
		"shadibrain.schema.json",
	]) {
		const from = path.join(REPO_ROOT, entry);
		const to = path.join(targetDir, entry);
		if (!fs.existsSync(from)) continue;
		fs.cpSync(from, to, {
			recursive: true,
			force: true,
			filter: (p) => !p.includes("__pycache__") && !p.endsWith(".pyc"),
		});
	}
	return targetDir;
}

function buildHooksForProfile(cfg, installRoot = REPO_ROOT) {
	const nodeBin = "node";
	const guardsDir = path.join(installRoot, "src", "guards");
	const coreDir = path.join(installRoot, "src", "core");
	const memDir = path.join(installRoot, "src", "memory");
	const aepDir = path.join(installRoot, "src", "aep");

	const hooks = {
		SessionStart: [],
		SubagentStart: [],
		UserPromptSubmit: [],
		PreToolUse: [],
		PostToolUse: [],
		SubagentStop: [],
		PreCompact: [],
		SessionEnd: [],
	};

	// Always-on in all profiles: SessionStart router + Bash Firewall + DLP Write Guard + Verification Gate
	hooks.SessionStart.push({
		hooks: [
			{
				type: "command",
				command: `${nodeBin} ${quotePath(path.join(coreDir, "skill-router.js"))} SessionStart`,
			},
		],
	});

	if (cfg.profile === "full") {
		hooks.SessionStart.push({
			hooks: [
				{
					type: "command",
					command: `${nodeBin} ${quotePath(path.join(memDir, "ledger.js"))} inject`,
				},
			],
		});
		hooks.SubagentStart.push({
			hooks: [
				{
					type: "command",
					command: `${nodeBin} ${quotePath(path.join(coreDir, "skill-router.js"))} SubagentStart`,
				},
			],
		});
	}

	if (cfg.guards.goGate || cfg.presets.conciseSte) {
		hooks.UserPromptSubmit.push({
			hooks: [
				{
					type: "command",
					command: `${nodeBin} ${quotePath(path.join(guardsDir, "lifecycle-guards.js"))} prompt`,
				},
			],
		});
	}

	if (cfg.guards.bashGuard) {
		hooks.PreToolUse.push({
			matcher: "Bash|PowerShell",
			hooks: [
				{
					type: "command",
					command: `${nodeBin} ${quotePath(path.join(guardsDir, "bash-guard.js"))}`,
				},
			],
		});
	}

	if (cfg.guards.dlpWriteGuard || cfg.presets.noEmDash) {
		hooks.PreToolUse.push({
			matcher: "Write|Edit|MultiEdit",
			hooks: [
				{
					type: "command",
					command: `${nodeBin} ${quotePath(path.join(guardsDir, "lifecycle-guards.js"))} write-guard`,
				},
			],
		});
	}

	if (cfg.guards.goGate) {
		hooks.PreToolUse.push({
			matcher: "Agent|Task",
			hooks: [
				{
					type: "command",
					command: `${nodeBin} ${quotePath(path.join(guardsDir, "lifecycle-guards.js"))} spawn-guard`,
				},
			],
		});
	}

	if (cfg.guards.aepLattice) {
		hooks.PreToolUse.push({
			matcher: ".*",
			hooks: [
				{
					type: "command",
					command: `${nodeBin} ${quotePath(path.join(aepDir, "aep-admit.js"))}`,
				},
			],
		});
	}

	if (cfg.guards.lintGate) {
		hooks.PostToolUse.push({
			matcher: "Write|Edit|MultiEdit",
			hooks: [
				{
					type: "command",
					command: `${nodeBin} ${quotePath(path.join(guardsDir, "lint-gate.js"))}`,
				},
			],
		});
	}

	if (cfg.guards.loopBreaker && cfg.boosters.enabled) {
		hooks.PostToolUse.push({
			matcher: "Bash|PowerShell|Write|Edit|MultiEdit",
			hooks: [
				{
					type: "command",
					command: `${nodeBin} ${quotePath(path.join(guardsDir, "loop-gate.js"))}`,
				},
			],
		});
	}

	if (cfg.guards.verificationGate) {
		hooks.SubagentStop.push({
			hooks: [
				{
					type: "command",
					command: `${nodeBin} ${quotePath(path.join(guardsDir, "lifecycle-guards.js"))} verify-stop`,
				},
			],
		});
	}

	if ((cfg.memory && cfg.memory.sessionCapture) || cfg.presets.obsidianVault) {
		const captureCmd = `${nodeBin} ${quotePath(path.join(coreDir, "session-capture.js"))}`;
		hooks.PreCompact.push({
			hooks: [{ type: "command", command: captureCmd }],
		});
		hooks.SessionEnd.push({
			hooks: [{ type: "command", command: captureCmd }],
		});
	}

	// Drop empty events so settings.json stays clean
	for (const k of Object.keys(hooks)) {
		if (!hooks[k].length) delete hooks[k];
	}
	return hooks;
}

function isShadibrainHookGroup(group) {
	return JSON.stringify(group || {})
		.toLowerCase()
		.includes(MARKER);
}

function mergeSettings(existing, cfg, installRoot = REPO_ROOT) {
	const next = structuredClone(
		existing && typeof existing === "object" ? existing : {},
	);
	if (!next.hooks || typeof next.hooks !== "object") next.hooks = {};

	// Strip any previous shadibrain entries cleanly before adding current profile hooks
	for (const event of Object.keys(next.hooks)) {
		if (Array.isArray(next.hooks[event])) {
			next.hooks[event] = next.hooks[event].filter(
				(g) => !isShadibrainHookGroup(g),
			);
			if (!next.hooks[event].length) delete next.hooks[event];
		}
	}

	const sbHooks = buildHooksForProfile(cfg, installRoot);
	for (const [event, groups] of Object.entries(sbHooks)) {
		next.hooks[event] = [...(next.hooks[event] || []), ...groups];
	}

	if (cfg.boosters.enabled && cfg.boosters.mcpServer) {
		if (!next.mcpServers || typeof next.mcpServers !== "object")
			next.mcpServers = {};
		next.mcpServers["shadibrain-boosters"] = {
			command:
				cfg.boosters.pythonBin ||
				(process.platform === "win32" ? "python" : "python3"),
			args: [path.join(installRoot, "boosters", "sb_mcp_server.py")],
		};
	} else if (next.mcpServers && next.mcpServers["shadibrain-boosters"]) {
		delete next.mcpServers["shadibrain-boosters"];
	}

	return next;
}

function removeShadibrainFromSettings(existing) {
	const next = structuredClone(
		existing && typeof existing === "object" ? existing : {},
	);
	if (next.hooks && typeof next.hooks === "object") {
		for (const event of Object.keys(next.hooks)) {
			if (Array.isArray(next.hooks[event])) {
				next.hooks[event] = next.hooks[event].filter(
					(g) => !isShadibrainHookGroup(g),
				);
				if (!next.hooks[event].length) delete next.hooks[event];
			}
		}
	}
	if (next.mcpServers && next.mcpServers["shadibrain-boosters"]) {
		delete next.mcpServers["shadibrain-boosters"];
	}
	return next;
}

function parsePresets(raw) {
	const presets = {
		conciseSte: false,
		noEmDash: false,
		obsidianVault: false,
	};
	if (!raw) return presets;
	const items = String(raw)
		.split(",")
		.map((s) => s.trim().toLowerCase())
		.filter(Boolean);
	for (const item of items) {
		if (item === "design-unslop" || item === "designunslop") {
			process.stderr.write(
				"shadibrain: preset 'design-unslop' was removed from shadibrain and is now a separate project (ignored).\n",
			);
		} else if (item === "concise-ste" || item === "concise") {
			presets.conciseSte = true;
			presets.noEmDash = true;
		} else if (item === "no-em-dash") presets.noEmDash = true;
		else if (item === "obsidian-vault" || item === "obsidian")
			presets.obsidianVault = true;
	}
	return presets;
}

function ask(rl, question) {
	return new Promise((resolve) =>
		rl.question(question, (ans) => resolve(ans.trim())),
	);
}

async function runWizard(opts = {}) {
	const baseDir = opts.claudeDir ? path.resolve(opts.claudeDir) : claudeDir();
	const settingsFile = path.join(baseDir, "settings.json");
	const configFile = opts.configPath || defaultConfigPath();
	const dryRun = Boolean(opts.dryRun);

	if (opts.uninstall) {
		if (!fs.existsSync(settingsFile)) {
			return {
				action: "uninstall",
				changed: false,
				settingsFile,
				message: "No Claude Code settings.json found; nothing to uninstall.",
			};
		}
		const existing = JSON.parse(
			fs.readFileSync(settingsFile, "utf8").replace(/^\uFEFF/, ""),
		);
		const cleaned = removeShadibrainFromSettings(existing);
		if (!dryRun) {
			const backup = `${settingsFile}.shadibrain-backup-${Date.now()}.json`;
			fs.copyFileSync(settingsFile, backup);
			atomicWrite(settingsFile, JSON.stringify(cleaned, null, 2) + "\n");
			fs.rmSync(path.join(shadibrainHome(), "app"), {
				recursive: true,
				force: true,
			});
			return {
				action: "uninstall",
				changed: true,
				settingsFile,
				backup,
				message: `shadibrain hooks & MCP removed from ${settingsFile} (backup: ${backup}).`,
			};
		}
		return {
			action: "uninstall",
			dryRun: true,
			settingsFile,
			preview: cleaned,
		};
	}

	let profile = opts.profile;
	let presets = parsePresets(opts.presets);
	let vaultPath = opts.vault || "";
	const sessionCaptureOptIn = Boolean(
		opts.sessionCapture || presets.obsidianVault,
	);

	if (!opts.yes && !profile && process.stdin.isTTY) {
		const rl = readline.createInterface({
			input: process.stdin,
			output: process.stdout,
		});
		try {
			console.log("\nshadibrain Setup Wizard (Claude Code)");
			console.log(
				"------------------------------------------------------------",
			);
			console.log(
				"1) minimal  : Bash Firewall + DLP Write Guard + Budget Auditor + Verify Gate",
			);
			console.log(
				"2) standard : Minimal + PostToolUse Lint Gate + Loop Breaker + 17 Zero-Token Boosters + MCP (Recommended)",
			);
			console.log(
				"3) full     : Standard + Go-Gate + Dynamic Skill Router + Cross-Session Ledger",
			);
			const pAns = await ask(rl, "Choose profile [1/2/3] (default 2): ");
			profile = pAns === "1" ? "minimal" : pAns === "3" ? "full" : "standard";

			console.log(
				"\nOpt-in opinionated presets (comma-separated, or leave blank for pure core):",
			);
			console.log("  concise-ste, obsidian-vault");
			const preAns = await ask(rl, "Presets (default none): ");
			presets = parsePresets(preAns);
			if (presets.obsidianVault) {
				vaultPath = await ask(
					rl,
					"Path to your Obsidian/Markdown vault (optional): ",
				);
			}
		} finally {
			rl.close();
		}
	}

	profile = PROFILES[profile] ? profile : "standard";
	const cfg = deepMerge(PROFILES[profile], {
		$schema:
			"https://raw.githubusercontent.com/shadsks/shadibrain/main/shadibrain.schema.json",
		profile,
		presets,
		memory: {
			ledgerDir: path.join(shadibrainHome(), "memory", "ledgers"),
			vaultDir: vaultPath ? path.resolve(vaultPath) : "",
			sessionCapture: sessionCaptureOptIn,
		},
	});

	const installRoot = opts.link
		? REPO_ROOT
		: path.join(shadibrainHome(), "app");

	let existing = {};
	if (fs.existsSync(settingsFile)) {
		existing = JSON.parse(
			fs.readFileSync(settingsFile, "utf8").replace(/^\uFEFF/, ""),
		);
	}
	const merged = mergeSettings(existing, cfg, installRoot);

	if (dryRun) {
		return {
			action: "install",
			dryRun: true,
			profile,
			installRoot,
			configFile,
			settingsFile,
			config: cfg,
			settingsPreview: merged,
		};
	}

	if (!opts.link) {
		syncRuntimePackage(installRoot);
	}

	let backup = null;
	if (fs.existsSync(settingsFile)) {
		backup = `${settingsFile}.shadibrain-backup-${Date.now()}.json`;
		fs.copyFileSync(settingsFile, backup);
	}
	atomicWrite(configFile, JSON.stringify(cfg, null, 2) + "\n");
	atomicWrite(settingsFile, JSON.stringify(merged, null, 2) + "\n");

	return {
		action: "install",
		dryRun: false,
		profile,
		installRoot,
		configFile,
		settingsFile,
		backup,
		wiredEvents: Object.keys(buildHooksForProfile(cfg, installRoot)),
		mcpEnabled: Boolean(cfg.boosters.enabled && cfg.boosters.mcpServer),
	};
}

module.exports = {
	buildHooksForProfile,
	mergeSettings,
	removeShadibrainFromSettings,
	parsePresets,
	runWizard,
};
