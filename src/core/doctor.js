#!/usr/bin/env node

// shadibrain Self-Healing Diagnostics (`shadibrain doctor`).
// Verifies runtime prerequisites, Claude Code settings.json hook wiring (quoted & unquoted),
// MCP server registration, context-injection budget & skill description caps (<=1,536 chars),
// prompt-cache byte stability, route-matrix validity, pm-skills manual-only compliance,
// and legacy claude-mem/mem0 leftover detection + local port probing. Zero runtime dependencies.

const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const { execFile, spawnSync } = require("child_process");
const { claudeDir, defaultConfigPath, loadConfig } = require("./config");
const { measure } = require("./budget");
const { hookOutput, loadRouterText } = require("./skill-router");
const pmManual = require("./pm-manual");

const SKILL_DESC_MAX_CHARS = 1536;
const BUDGET_ALWAYS_LOADED = 24000;
const BUDGET_SESSION_START = 36000;
const LEGACY_PORT_DEFAULT = 37777;
const PROBE_TIMEOUT_MS = 250;
const SUMMED_HOOK_KEYS = [
	"hookDoctor",
	"hookLedgerInject",
	"hookRouterSessionStart",
];

const isAbsent = (e) => e && (e.code === "ENOENT" || e.code === "ENOTDIR");

function checkCmd(bin, args = ["--version"]) {
	if (!onPath(bin) && !path.isAbsolute(bin)) return { ok: false, version: null };
	const r = spawnSync(bin, args, {
		encoding: "utf8",
		timeout: 2500,
		windowsHide: true,
	});
	if (r.error || r.status !== 0) return { ok: false, version: null };
	const line = (r.stdout || r.stderr || "").trim().split(/\r?\n/)[0] || "ok";
	return { ok: true, version: line };
}

function checkCmdAsync(bin, args = ["--version"]) {
	if (!onPath(bin) && !path.isAbsolute(bin)) {
		return Promise.resolve({ ok: false, version: null });
	}
	return new Promise((resolve) => {
		execFile(
			bin,
			args,
			{ encoding: "utf8", timeout: 2500, windowsHide: true },
			(err, stdout, stderr) => {
				if (err) return resolve({ ok: false, version: null });
				const line = (stdout || stderr || "").trim().split(/\r?\n/)[0] || "ok";
				resolve({ ok: true, version: line });
			},
		);
	});
}

function onPath(name, envPath = process.env.PATH || "") {
	const dirs = String(envPath).split(path.delimiter).filter(Boolean);
	const exts =
		process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
	return dirs.some((d) =>
		exts.some((x) => {
			try {
				return fs.statSync(path.join(d, name + x)).isFile();
			} catch {
				return false;
			}
		}),
	);
}

// Extract unescaped hook command strings for one event (groups[].hooks[].command).
// Avoids JSON.stringify substring bugs where quoted script paths serialize as \".
function hookCommands(settings, event) {
	const groups = ((settings && settings.hooks) || {})[event];
	if (!Array.isArray(groups)) return [];
	return groups
		.flatMap((g) => (g && Array.isArray(g.hooks) ? g.hooks : []))
		.map((h) => h && h.command)
		.filter((c) => typeof c === "string");
}

// True when `command` invokes `script` (quoted or unquoted) and, if given, passes `arg` immediately after.
function commandRuns(command, script, arg) {
	const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const tail = arg ? `["']?\\s+${esc(arg)}(\\s|$)` : `(["'\\s]|$)`;
	return new RegExp(esc(script) + tail).test(String(command || ""));
}

function auditKnowledgeHooks(settings) {
	const specs = [
		["SessionStart", "ledger.js", "inject"],
		["SessionEnd", "session-capture.js", undefined],
		["PreCompact", "session-capture.js", undefined],
	];
	const ok = [];
	const missing = [];
	for (const [ev, script, arg] of specs) {
		const has = hookCommands(settings, ev).some((c) =>
			commandRuns(c, script, arg),
		);
		if (has) ok.push(`${script} hook on ${ev}`);
		else missing.push(`${script} hook missing on ${ev} in settings.json`);
	}
	return { ok, missing };
}

// Parse a top-level YAML frontmatter field: handles single-line, quoted, and multi-paragraph
// block scalars (> / | with optional indent/chomp indicators and comments).
function frontmatterField(fm, key) {
	const lines = String(fm || "").split(/\r?\n/);
	const i = lines.findIndex((l) => l.startsWith(`${key}:`));
	if (i < 0) return "";
	const first = lines[i].slice(key.length + 1).trim();
	const isBlock = /^[>|][1-9]?[+-]?[1-9]?\s*(#.*)?$/.test(first);
	const parts = isBlock ? [] : [first];
	for (let j = i + 1; j < lines.length; j++) {
		if (/^\s+\S/.test(lines[j])) parts.push(lines[j].trim());
		else if (!(isBlock && /^\s*$/.test(lines[j]))) break;
	}
	return parts.join(" ").replace(/^(["'])([\s\S]*)\1$/, "$2");
}

// Check user-level skills/*/SKILL.md descriptions against Claude Code's 1,536-char listing cap.
function skillDescWarnings(
	dir = path.join(claudeDir(), "skills"),
	limit = SKILL_DESC_MAX_CHARS,
) {
	let names;
	try {
		names = fs.readdirSync(dir);
	} catch (e) {
		return isAbsent(e)
			? []
			: [
					`skills folder unreadable (${e.code || e.message}). Fix: check permissions of ${dir}`,
				];
	}
	const warns = [];
	for (const name of names) {
		let text;
		try {
			text = fs.readFileSync(path.join(dir, name, "SKILL.md"), "utf8");
		} catch (e) {
			if (!isAbsent(e)) {
				warns.push(
					`skill ${name}: SKILL.md unreadable (${e.code || e.message}). Fix: check ${path.join(dir, name, "SKILL.md")}`,
				);
			}
			continue;
		}
		const fm = (text.match(/^---\r?\n([\s\S]*?)\r?\n---/) || [])[1];
		if (!fm) continue;
		const when = frontmatterField(fm, "when_to_use");
		const len =
			frontmatterField(fm, "description").length + (when ? 1 + when.length : 0);
		if (len > limit) {
			warns.push(
				`skill ${name}: description + when_to_use is ${len} chars, over the ${limit} listing cap. Fix: shorten SKILL.md`,
			);
		}
	}
	return warns;
}

function budgetWarnings(measured, opts = {}) {
	const alwaysBudget = opts.alwaysBudget || BUDGET_ALWAYS_LOADED;
	const sessionBudget = opts.sessionBudget || BUDGET_SESSION_START;
	const hookKeys = opts.summedHookKeys || SUMMED_HOOK_KEYS;
	const fmt = (v) => Number(v).toLocaleString("en-US");
	const warns = [];

	for (const k of hookKeys) {
		if (Object.hasOwn(measured, k) && typeof measured[k] !== "number") {
			warns.push(
				`cannot measure ${k} (${measured[k]}), so context totals are understated. Fix: shadibrain budget`,
			);
		}
	}

	const alwaysTotal =
		measured.alwaysLoadedTotalExcludingSkillListings ??
		measured.alwaysLoadedChars ??
		0;
	const sessionTotal =
		measured.sessionStartTotal ??
		measured.sessionStartTotalWithPonytail ??
		measured.totalSessionStartChars ??
		0;

	if (alwaysTotal > alwaysBudget) {
		warns.push(
			`always-loaded context is ${fmt(alwaysTotal)} chars, over the ${fmt(alwaysBudget)} budget (BUDGET_ALWAYS_LOADED). Fix: run shadibrain budget and trim`,
		);
	}
	if (sessionTotal > sessionBudget) {
		warns.push(
			`session-start context is ${fmt(sessionTotal)} chars, over the ${fmt(sessionBudget)} budget (BUDGET_SESSION_START). Fix: run shadibrain budget and trim`,
		);
	}
	return warns;
}

function routeMatrixCheck(
	file = path.resolve(__dirname, "..", "router", "route-matrix.json"),
) {
	let raw;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch (e) {
		if (isAbsent(e)) {
			return { issue: `route-matrix.json missing (${file})` };
		}
		return {
			issue: `route-matrix.json unreadable (${e.code || e.message})`,
		};
	}
	let matrix;
	try {
		matrix = JSON.parse(raw.replace(/^\uFEFF/, ""));
	} catch (e) {
		return { issue: `route-matrix.json invalid JSON (${e.message})` };
	}
	const routes =
		matrix &&
		typeof matrix === "object" &&
		!Array.isArray(matrix) &&
		matrix.routes &&
		typeof matrix.routes === "object" &&
		!Array.isArray(matrix.routes)
			? matrix.routes
			: null;
	const names = routes ? Object.keys(routes) : [];
	if (!names.length) {
		return { issue: "route-matrix.json missing or empty routes map" };
	}
	const empty = names.filter(
		(n) =>
			!routes[n] || !Array.isArray(routes[n].chain) || !routes[n].chain.length,
	);
	if (empty.length) {
		return {
			issue: `route-matrix.json has route(s) with empty chains: ${empty.join(", ")}`,
		};
	}
	return { ok: `route-matrix.json valid (${names.length} routes)` };
}

// Probe 127.0.0.1:port with short timeout. Only ECONNREFUSED proves the port is free.
function portProbe(port, timeoutMs = PROBE_TIMEOUT_MS, connect = net.connect) {
	return new Promise((resolve) => {
		const sock = connect({ host: "127.0.0.1", port });
		let settled = false;
		const done = (state) => {
			if (settled) return;
			settled = true;
			try {
				sock.destroy();
			} catch {
				// Socket already destroyed
			}
			resolve(state);
		};
		sock.setTimeout(timeoutMs, () => done("ETIMEDOUT"));
		sock.once("connect", () => done("open"));
		sock.once("error", (e) =>
			done(
				e && e.code === "ECONNREFUSED"
					? "refused"
					: (e && e.code) || "EUNKNOWN",
			),
		);
	});
}

async function legacyPortCheck(
	port = Number(process.env.SHADIBRAIN_LEGACY_PORT) || LEGACY_PORT_DEFAULT,
	timeoutMs = PROBE_TIMEOUT_MS,
	connect = net.connect,
) {
	const state = await portProbe(port, timeoutMs, connect);
	if (state === "open") {
		return {
			issue: `something listens on 127.0.0.1:${port} (legacy claude-mem worker?). Fix: stop legacy sessions and migrate with shadibrain migrate`,
		};
	}
	if (state === "refused") {
		return { ok: `nothing listens on 127.0.0.1:${port}` };
	}
	return {
		warn: `cannot tell if 127.0.0.1:${port} is free (${state}). Check active listeners manually`,
	};
}

function auditLegacyLeftovers(opts = {}) {
	const baseClaude = opts.claudeDir
		? path.resolve(opts.claudeDir)
		: claudeDir();
	const home = opts.homeDir ? path.resolve(opts.homeDir) : os.homedir();
	const envPath = opts.envPath !== undefined ? opts.envPath : process.env.PATH;
	const issues = [];
	const ok = [];

	const cmCache = path.join(baseClaude, "plugins", "cache", "thedotmack");
	if (fs.existsSync(cmCache)) {
		issues.push(
			"legacy claude-mem plugin cache plugins/cache/thedotmack exists. Fix: migrate with shadibrain migrate and remove cache",
		);
	} else {
		ok.push("no claude-mem plugin cache");
	}

	const cmHome = path.join(home, ".claude-mem");
	if (fs.existsSync(cmHome)) {
		issues.push(
			"legacy ~/.claude-mem folder exists. Fix: archive & import with shadibrain migrate --final before removing",
		);
	} else {
		ok.push("no ~/.claude-mem folder");
	}

	if (onPath("mem0", envPath)) {
		issues.push(
			"legacy mem0 CLI is on PATH. Fix: migrate records with shadibrain migrate and uninstall mem0",
		);
	} else {
		ok.push("mem0 not on PATH");
	}

	return { issues, ok };
}

function checkCacheStability(cfg) {
	if (process.env.SHADIBRAIN_DOCTOR_SUBPROCESS === "1") {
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
		const stable =
			r1.status === 0 && r2.status === 0 && r1.stdout === r2.stdout;
		return { stable, chars: (r1.stdout || "").length };
	}
	const resolvedCfg = cfg || loadConfig();
	const out1 = hookOutput("SessionStart", loadRouterText(resolvedCfg));
	const out2 = hookOutput("SessionStart", loadRouterText(resolvedCfg));
	return { stable: out1 === out2, chars: out1.length };
}

function inspectClaudeSettings(baseDir) {
	const settingsFile = path.join(baseDir, "settings.json");
	if (!fs.existsSync(settingsFile)) {
		return {
			exists: false,
			wiredHooks: [],
			mcpWired: false,
			file: settingsFile,
			parsed: {},
		};
	}
	try {
		const raw = fs.readFileSync(settingsFile, "utf8").replace(/^\uFEFF/, "");
		const parsed = JSON.parse(raw);
		const hooks = parsed.hooks || {};
		const wiredHooks = [];
		for (const [event, groups] of Object.entries(hooks)) {
			const cmds = hookCommands(parsed, event);
			if (
				cmds.some((c) => c.includes("shadibrain")) ||
				JSON.stringify(groups || []).includes("shadibrain")
			) {
				wiredHooks.push(event);
			}
		}
		const mcpWired = Boolean(
			parsed.mcpServers && parsed.mcpServers["shadibrain-boosters"],
		);
		return { exists: true, wiredHooks, mcpWired, file: settingsFile, parsed };
	} catch (e) {
		return {
			exists: true,
			error: e.message,
			wiredHooks: [],
			mcpWired: false,
			file: settingsFile,
			parsed: {},
		};
	}
}

function buildDoctorReport(opts, toolVersions) {
	const baseDir = opts.claudeDir ? path.resolve(opts.claudeDir) : claudeDir();
	const cfg = opts.config || loadConfig();
	const configFile = defaultConfigPath();

	const nodeInfo = { ok: true, version: process.version };
	const { pythonInfo, gitInfo, ruffInfo, biomeInfo } = toolVersions;

	const settings = inspectClaudeSettings(baseDir);
	const budget = measure({
		claudeDir: baseDir,
		config: cfg,
		skipHooks: opts.skipHooks,
	});
	const cache = checkCacheStability(cfg);
	const routeCheck = routeMatrixCheck(opts.routeMatrixFile);
	const skillWarns = skillDescWarnings(path.join(baseDir, "skills"));
	const legacy = auditLegacyLeftovers({
		claudeDir: baseDir,
		homeDir: opts.homeDir,
		envPath: opts.envPath,
	});
	const knowledgeHooks = auditKnowledgeHooks(settings.parsed);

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
			name: "Route matrix integrity",
			status: routeCheck.issue ? "fail" : "pass",
			detail: routeCheck.issue || routeCheck.ok,
		},
		{
			name: "Optional linters (ruff / biome)",
			status: "info",
			detail: `ruff=${ruffInfo.ok ? "yes" : "no"}, biome=${biomeInfo.ok ? "yes" : "no"} (built-in DLP always active)`,
		},
	];

	if (skillWarns.length > 0) {
		checks.push({
			name: "Skill description listing caps",
			status: "warn",
			detail: `${skillWarns.length} skill(s) exceed ${SKILL_DESC_MAX_CHARS} chars: ${skillWarns[0]}`,
		});
	}

	if (legacy.issues.length > 0) {
		checks.push({
			name: "Legacy memory leftovers",
			status: "warn",
			detail: legacy.issues.join("; "),
		});
	}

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
		settings: {
			exists: settings.exists,
			wiredHooks: settings.wiredHooks,
			mcpWired: settings.mcpWired,
			file: settings.file,
			error: settings.error,
		},
		cache,
		knowledgeHooks,
		skillWarnings: skillWarns,
		legacy,
	};
}

function runDoctor(opts = {}) {
	const cfg = opts.config || loadConfig();
	const toolVersions = {
		pythonInfo: checkCmd(cfg.boosters.pythonBin || "python", ["--version"]),
		gitInfo: checkCmd("git", ["--version"]),
		ruffInfo: checkCmd("ruff", ["--version"]),
		biomeInfo: checkCmd("biome", ["--version"]),
	};
	return buildDoctorReport({ ...opts, config: cfg }, toolVersions);
}

async function runDoctorAsync(opts = {}) {
	const cfg = opts.config || loadConfig();
	const [pythonInfo, gitInfo, ruffInfo, biomeInfo, portRes] = await Promise.all([
		checkCmdAsync(cfg.boosters.pythonBin || "python", ["--version"]),
		checkCmdAsync("git", ["--version"]),
		checkCmdAsync("ruff", ["--version"]),
		checkCmdAsync("biome", ["--version"]),
		legacyPortCheck(opts.legacyPort, opts.probeTimeoutMs, opts.connect),
	]);
	const report = buildDoctorReport(
		{ ...opts, config: cfg },
		{ pythonInfo, gitInfo, ruffInfo, biomeInfo },
	);
	report.legacyPort = portRes;
	if (portRes.issue) {
		report.checks.push({
			name: "Legacy worker port probe",
			status: "warn",
			detail: portRes.issue,
		});
	} else if (portRes.warn) {
		report.checks.push({
			name: "Legacy worker port probe",
			status: "warn",
			detail: portRes.warn,
		});
	}
	return report;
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

module.exports = {
	SKILL_DESC_MAX_CHARS,
	BUDGET_ALWAYS_LOADED,
	BUDGET_SESSION_START,
	LEGACY_PORT_DEFAULT,
	PROBE_TIMEOUT_MS,
	SUMMED_HOOK_KEYS,
	onPath,
	hookCommands,
	commandRuns,
	auditKnowledgeHooks,
	frontmatterField,
	skillDescWarnings,
	budgetWarnings,
	routeMatrixCheck,
	portProbe,
	legacyPortCheck,
	auditLegacyLeftovers,
	runDoctor,
	runDoctorAsync,
	formatDoctor,
};

if (require.main === module) {
	const asJson = process.argv.includes("--json");
	const rep = runDoctor();
	console.log(asJson ? JSON.stringify(rep, null, 2) : formatDoctor(rep));
	process.exitCode = rep.ok ? 0 : 1;
}
