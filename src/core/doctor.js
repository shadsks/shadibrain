#!/usr/bin/env node

// shadibrain Self-Healing Diagnostics (`shadibrain doctor`).
// Verifies runtime prerequisites, Claude Code settings.json hook wiring, MCP server registration,
// context-injection budget status, prompt-cache byte stability, and active presets.

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { claudeDir, defaultConfigPath, loadConfig } = require("./config");
const { measure } = require("./budget");
const pmManual = require("./pm-manual");

function checkCmd(bin, args = ["--version"]) {
	const r = spawnSync(bin, args, {
		encoding: "utf8",
		timeout: 2500,
		windowsHide: true,
	});
	if (r.error || r.status !== 0) return { ok: false, version: null };
	const line = (r.stdout || r.stderr || "").trim().split(/\r?\n/)[0] || "ok";
	return { ok: true, version: line };
}

function checkCacheStability() {
	const script = path.join(__dirname, "skill-router.js");
	const run = () =>
		spawnSync(process.execPath, [script, "SessionStart"], {
			input: "{}",
			encoding: "utf8",
			timeout: 2500,
			windowsHide: true,
		});
	const r1 = run();
	const r2 = run();
	const stable = r1.status === 0 && r2.status === 0 && r1.stdout === r2.stdout;
	return { stable, chars: (r1.stdout || "").length };
}

function inspectClaudeSettings(baseDir) {
	const settingsFile = path.join(baseDir, "settings.json");
	if (!fs.existsSync(settingsFile)) {
		return {
			exists: false,
			wiredHooks: [],
			mcpWired: false,
			file: settingsFile,
		};
	}
	try {
		const raw = fs.readFileSync(settingsFile, "utf8").replace(/^\uFEFF/, "");
		const parsed = JSON.parse(raw);
		const hooks = parsed.hooks || {};
		const wiredHooks = [];
		for (const [event, groups] of Object.entries(hooks)) {
			const serialized = JSON.stringify(groups || []);
			if (serialized.includes("shadibrain")) wiredHooks.push(event);
		}
		const mcpWired = Boolean(
			parsed.mcpServers && parsed.mcpServers["shadibrain-boosters"],
		);
		return { exists: true, wiredHooks, mcpWired, file: settingsFile };
	} catch (e) {
		return {
			exists: true,
			error: e.message,
			wiredHooks: [],
			mcpWired: false,
			file: settingsFile,
		};
	}
}

function runDoctor(opts = {}) {
	const baseDir = opts.claudeDir ? path.resolve(opts.claudeDir) : claudeDir();
	const cfg = opts.config || loadConfig();
	const configFile = defaultConfigPath();

	const nodeInfo = { ok: true, version: process.version };
	const pythonInfo = checkCmd(cfg.boosters.pythonBin || "python", [
		"--version",
	]);
	const gitInfo = checkCmd("git", ["--version"]);
	const ruffInfo = checkCmd("ruff", ["--version"]);
	const biomeInfo = checkCmd("biome", ["--version"]);

	const settings = inspectClaudeSettings(baseDir);
	const budget = measure({
		claudeDir: baseDir,
		config: cfg,
		skipHooks: opts.skipHooks,
	});
	const cache = checkCacheStability();

	const checks = [
		{ name: "Node.js runtime", status: "pass", detail: nodeInfo.version },
		{
			name: "Python 3.11+ (zero-token boosters)",
			status: pythonInfo.ok ? "pass" : cfg.boosters.enabled ? "warn" : "skip",
			detail: pythonInfo.ok
				? pythonInfo.version
				: "not found on PATH (boosters optional)",
		},
		{
			name: "Git CLI",
			status: gitInfo.ok ? "pass" : "warn",
			detail: gitInfo.ok ? gitInfo.version : "not found",
		},
		{
			name: "shadibrain config",
			status: fs.existsSync(configFile) ? "pass" : "info",
			detail: fs.existsSync(configFile)
				? `${configFile} (profile=${cfg.profile})`
				: `using defaults (profile=${cfg.profile}); run "shadibrain init"`,
		},
		{
			name: "Claude Code hooks wired",
			status: settings.wiredHooks.length > 0 ? "pass" : "info",
			detail:
				settings.wiredHooks.length > 0
					? `${settings.wiredHooks.join(", ")} in ${settings.file}`
					: `not wired yet in ${settings.file} (run "shadibrain init")`,
		},
		{
			name: "Zero-token MCP server",
			status: settings.mcpWired ? "pass" : "info",
			detail: settings.mcpWired
				? "shadibrain-boosters registered"
				: "not registered (enabled in standard/full profile)",
		},
		{
			name: "Context injection budget",
			status:
				budget.status === "fail"
					? "fail"
					: budget.status === "warn"
						? "warn"
						: "pass",
			detail: `${budget.alwaysLoadedChars} chars (~${budget.estAlwaysTokens} tokens; warn>${cfg.budgets.alwaysLoadedWarnChars})`,
		},
		{
			name: "Prompt-cache byte stability",
			status: cache.stable ? "pass" : "fail",
			detail: cache.stable
				? `deterministic (${cache.chars} chars)`
				: "non-deterministic SessionStart output detected",
		},
		{
			name: "Optional linters (ruff / biome)",
			status: "info",
			detail: `ruff=${ruffInfo.ok ? "yes" : "no"}, biome=${biomeInfo.ok ? "yes" : "no"} (built-in DLP always active)`,
		},
	];

	const activePresets = Object.entries(cfg.presets)
		.filter(([, v]) => v)
		.map(([k]) => k);

	const pmCacheRoot = path.join(
		baseDir,
		"plugins",
		"cache",
		pmManual.DEFAULT_PLUGIN,
	);
	if (fs.existsSync(pmCacheRoot)) {
		const pmRes = pmManual.run(path.join(baseDir, "plugins"), { check: true });
		if (pmRes.errors.length > 0) {
			checks.push({
				name: "pm-skills manual-only flag",
				status: "warn",
				detail: `${pmRes.errors.length} error(s) reading plugin cache`,
			});
		} else if (pmRes.changed.length > 0) {
			checks.push({
				name: "pm-skills manual-only flag",
				status: "warn",
				detail: `missing on ${pmRes.changed.length} of ${pmRes.total} file(s); run "shadibrain pm-manual"`,
			});
		} else {
			checks.push({
				name: "pm-skills manual-only flag",
				status: "pass",
				detail: `enforced on ${pmRes.total} cached file(s)`,
			});
		}
	}

	const ok = !checks.some((c) => c.status === "fail");
	return {
		ok,
		profile: cfg.profile,
		activePresets,
		checks,
		budget,
		settings,
		cache,
	};
}

function formatDoctor(report) {
	const badge = (s) =>
		({
			pass: "[PASS]",
			warn: "[WARN]",
			fail: "[FAIL]",
			info: "[INFO]",
			skip: "[SKIP]",
		})[s] || "[INFO]";
	const lines = [
		`shadibrain Doctor | Profile: ${report.profile} | Presets: ${report.activePresets.length ? report.activePresets.join(", ") : "none (pure core)"}`,
		"====================================================================",
		...report.checks.map(
			(c) => `${badge(c.status)} ${c.name.padEnd(34)} ${c.detail}`,
		),
		"====================================================================",
		report.ok
			? "Overall: HEALTHY"
			: "Overall: ATTENTION REQUIRED (see [FAIL] items above)",
	];
	return lines.join("\n");
}

module.exports = { runDoctor, formatDoctor };

if (require.main === module) {
	const asJson = process.argv.includes("--json");
	const rep = runDoctor();
	console.log(asJson ? JSON.stringify(rep, null, 2) : formatDoctor(rep));
	process.exitCode = rep.ok ? 0 : 1;
}
