#!/usr/bin/env node

// shadibrain Unified CLI (`shadibrain <command>`).
// Commands:
//   init [--profile minimal|standard|full] [--preset a,b] [--vault path] [--dry-run] [--yes] [--uninstall]
//   doctor [--json]
//   budget [--json]
//   bench [--json] [--svg]
//   boost <subcommand> [args...]   (dispatches to zero-token Python boosters)
//   mcp                            (starts zero-token stdio MCP server)
//   route <taskClass>              (shows recommended model tier & fallback chain)
//   ledger <inject|set|list>       (cross-session project task ledger)
//   check-bash <command>           (test a shell command against the Bash Firewall)

const path = require("path");
const { spawnSync } = require("child_process");
const pkg = require("../package.json");
const { loadConfig } = require("../src/core/config");
const { measure, formatReport } = require("../src/core/budget");
const { runDoctor, formatDoctor } = require("../src/core/doctor");
const { installCompanions, formatBootstrap } = require("../src/core/bootstrap");
const { runWizard } = require("../src/core/init");
const { classify } = require("../src/guards/bash-guard");
const { pickRoute } = require("../src/router/router");
const { runStatusline } = require("../src/core/statusline");
const {
	advise,
	formatSuggestions,
	mineSkillSuggestions,
	defaultLogsDir,
} = require("../src/core/suggest");
const pmManual = require("../src/core/pm-manual");
const graphifyLocal = require("../src/memory/graphify-local");
const precommit = require("../src/precommit/install");
const { runMigrate } = require("../src/core/migrate");

const REPO_ROOT = path.resolve(__dirname, "..");

function helpText() {
	return [
		`shadibrain v${pkg.version} - Deterministic Harness, Shell Firewall & Zero-Token Booster Stack`,
		"",
		"Usage: shadibrain <command> [options]",
		"",
		"Commands:",
		"  init            Interactive setup wizard to wire shadibrain into Claude Code",
		"                    --profile <minimal|standard|full>  Select modular profile",
		"                    --preset <list>   Opt-in presets: concise-ste,obsidian-vault",
		"                    --vault <path>    Path to Markdown/Obsidian vault (optional)",
		"                    --session-capture Enable opt-in SessionEnd/PreCompact redacted summary hook",
		"                    --dry-run         Preview settings.json & config without writing",
		"                    --link            Point hooks at current repo instead of copying to ~/.claude/shadibrain/app",
		"                    --yes             Non-interactive install with defaults/flags",
		"                    --uninstall       Cleanly remove shadibrain hooks & MCP (with backup)",
		"  doctor          Run health, hook, cache-stability, and budget diagnostics [--install] [--dry-run] [--only LIST] [--json]",
		"  budget          Audit unconditional session-start character & token injection [--json]",
		"  statusline      Render live terminal statusline (git, budget, telemetry) [--compact] [--width N] [--json]",
		"  suggest         Rank contextual next actions from repo state and action logs [--cwd DIR] [--mine] [--write] [--limit N] [--json]",
		"  pm-manual       Enforce disable-model-invocation: true on cached plugin skills [--check] [--auto] [--plugin NAME] [--all-plugins] [--json]",
		"  graph <cmd>     Local zero-API AST code graph (build|update|query|path|explain|stats) [--cwd DIR] [--undirected] [--limit N] [--json]",
		"  refine <cmd>    Evidence-backed lesson store (apply|list|index|promote|rollback|show) [--session L] [--go QUOTE] [--dry-run] [--dedupe]",
		"  precommit <cmd> Opt-in git pre-commit hook (install|uninstall|check) [repoPath] [--cmd CMD] [--chain] [--json]",
		"  migrate [flags] Migrate legacy claude-mem/mem0 stores to Markdown vault [--vault DIR] [--dry-run] [--manifest-out FILE] [--final]",
		"  bench           Run full 9-track offline benchmark suite [--json] [--svg] [--assert-budget]",
		"  bench-e2e       Run live 10-issue Claude Code A/B trace benchmark [--model sonnet] [--dry-run] [--svg]",
		"  boost <cmd>     Run any zero-token Python booster (query, blast, pack, contracts, memory, loop, cache-audit)",
		"  mcp             Launch the zero-token JSON-RPC 2.0 stdio MCP server",
		"  route <class>   Resolve model tier & fallback chain (plan|audit|build|tests|search|small-edit)",
		"  check-bash <c>  Test a shell command against the Bash/PowerShell Firewall [--powershell]",
		"  scan [target]   Static security scan (DLP + taint + ast-grep + semgrep) [--format text|json|sarif] [--out FILE]",
		"  aep <cmd>       Agent Execution Policy lattice firewall (build|admit|allow|switch|probe|tail)",
		"  hosts [--json]  Auto-detect installed coding agent hosts (Claude, Antigravity, Cursor, OpenCode, Hermes, Qoder)",
		"  coordinator     Coordinator mode status|reset|handoff-check <file>",
		"  ledger <cmd>    Manage per-project task ledger (list|set|inject)",
		"  --version, -v   Print version",
		"  --help, -h      Show this help",
	].join("\n");
}

const BOOL_FLAGS = new Set([
	"json",
	"install",
	"dry-run",
	"link",
	"yes",
	"uninstall",
	"session-capture",
	"compact",
	"svg",
	"powershell",
	"mine",
	"write",
	"no-budget",
	"check",
	"auto",
	"all-plugins",
	"undirected",
	"chain",
]);

function parseFlags(args) {
	const flags = { _: [] };
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a.startsWith("--")) {
			const eq = a.indexOf("=");
			if (eq > 0) {
				flags[a.slice(2, eq)] = a.slice(eq + 1);
			} else {
				const key = a.slice(2);
				const next = args[i + 1];
				if (!BOOL_FLAGS.has(key) && next && !next.startsWith("-")) {
					flags[key] = next;
					i++;
				} else {
					flags[key] = true;
				}
			}
		} else {
			flags._.push(a);
		}
	}
	return flags;
}

function pythonExitCode(result) {
	if (result.error) throw result.error;
	if (result.signal) throw new Error(`Python terminated by ${result.signal}`);
	return result.status ?? 1;
}

async function main() {
	const argv = process.argv.slice(2);
	const cmd = argv[0];

	if (!cmd || cmd === "-h" || cmd === "--help") {
		console.log(helpText());
		return;
	}
	if (cmd === "-v" || cmd === "--version") {
		console.log(pkg.version);
		return;
	}

	const rest = argv.slice(1);
	const flags = parseFlags(rest);

	if (cmd === "init") {
		const res = await runWizard({
			profile: typeof flags.profile === "string" ? flags.profile : undefined,
			presets:
				typeof flags.preset === "string"
					? flags.preset
					: typeof flags.presets === "string"
						? flags.presets
						: undefined,
			vault: typeof flags.vault === "string" ? flags.vault : undefined,
			sessionCapture: Boolean(flags["session-capture"]),
			claudeDir:
				typeof flags["claude-dir"] === "string"
					? flags["claude-dir"]
					: undefined,
			dryRun: Boolean(flags["dry-run"]),
			link: Boolean(flags.link),
			yes: Boolean(flags.yes),
			uninstall: Boolean(flags.uninstall),
		});
		if (flags.json || res.dryRun) {
			console.log(JSON.stringify(res, null, 2));
		} else if (res.action === "uninstall") {
			console.log(res.message);
		} else {
			console.log(`shadibrain installed (profile: ${res.profile})`);
			console.log(`  Runtime  : ${res.installRoot}`);
			console.log(`  Config   : ${res.configFile}`);
			console.log(`  Settings : ${res.settingsFile}`);
			if (res.backup) console.log(`  Backup   : ${res.backup}`);
			console.log(`  Hooks    : ${res.wiredEvents.join(", ")}`);
			console.log(
				`  MCP      : ${res.mcpEnabled ? "shadibrain-boosters enabled" : "disabled"}`,
			);
			console.log('\nNext: run "shadibrain doctor" to verify your setup.');
		}
		return;
	}

	if (cmd === "doctor") {
		if (flags.install) {
			const rep = installCompanions({
				dryRun: Boolean(flags["dry-run"]),
				only: typeof flags.only === "string" ? flags.only : undefined,
			});
			console.log(
				flags.json ? JSON.stringify(rep, null, 2) : formatBootstrap(rep),
			);
			process.exitCode = rep.ok ? 0 : 1;
			return;
		}
		const rep = runDoctor({
			claudeDir:
				typeof flags["claude-dir"] === "string"
					? flags["claude-dir"]
					: undefined,
		});
		console.log(flags.json ? JSON.stringify(rep, null, 2) : formatDoctor(rep));
		process.exitCode = rep.ok ? 0 : 1;
		return;
	}

	if (cmd === "budget") {
		const rep = measure({
			claudeDir:
				typeof flags["claude-dir"] === "string"
					? flags["claude-dir"]
					: undefined,
		});
		console.log(flags.json ? JSON.stringify(rep, null, 2) : formatReport(rep));
		process.exitCode = rep.status === "fail" ? 1 : 0;
		return;
	}

	if (cmd === "statusline") {
		const res = await runStatusline({
			claudeDir:
				typeof flags["claude-dir"] === "string"
					? flags["claude-dir"]
					: undefined,
			cwd: typeof flags.cwd === "string" ? flags.cwd : undefined,
			compact: Boolean(flags.compact),
			width: typeof flags.width === "string" ? Number(flags.width) : undefined,
			maxWidth:
				typeof flags["max-width"] === "string"
					? Number(flags["max-width"])
					: undefined,
		});
		console.log(flags.json ? JSON.stringify(res.snapshot, null, 2) : res.line);
		return;
	}

	if (cmd === "suggest") {
		const logsDir =
			typeof flags.logs === "string" ? flags.logs : defaultLogsDir();
		if (flags.mine) {
			const mined = mineSkillSuggestions(logsDir, {
				write: Boolean(flags.write),
			});
			if (flags.json) {
				console.log(JSON.stringify(mined, null, 2));
			} else if (flags.write) {
				console.log(
					`${mined.items.length} suggestion(s) written to ${mined.file}`,
				);
			} else {
				console.log(mined.markdown.trimEnd());
			}
			return;
		}
		const res = advise({
			cwd: typeof flags.cwd === "string" ? flags.cwd : undefined,
			logsDir,
			claudeDir:
				typeof flags["claude-dir"] === "string"
					? flags["claude-dir"]
					: undefined,
			limit: typeof flags.limit === "string" ? Number(flags.limit) : undefined,
			write: Boolean(flags.write),
			includeBudget: !flags["no-budget"],
		});
		console.log(
			flags.json ? JSON.stringify(res, null, 2) : formatSuggestions(res),
		);
		return;
	}

	if (cmd === "pm-manual") {
		const res = pmManual.run(
			flags._[0] ||
				pmManual.defaultPluginsDir(
					typeof flags["claude-dir"] === "string"
						? flags["claude-dir"]
						: undefined,
				),
			{
				check: Boolean(flags.check),
				mode: flags.auto ? "auto" : "manual",
				plugin: typeof flags.plugin === "string" ? flags.plugin : undefined,
				allPlugins: Boolean(flags["all-plugins"]),
			},
		);
		console.log(
			flags.json ? JSON.stringify(res, null, 2) : pmManual.formatPmManual(res),
		);
		if (res.errors.length > 0) process.exitCode = 2;
		else if (flags.check && res.changed.length > 0) process.exitCode = 1;
		else process.exitCode = 0;
		return;
	}

	if (cmd === "graph") {
		const sub = flags._[0] || "stats";
		const cwd =
			typeof flags.cwd === "string" ? path.resolve(flags.cwd) : process.cwd();
		const outDir =
			typeof flags["out-dir"] === "string" ? flags["out-dir"] : undefined;

		if (sub === "build" || sub === "update") {
			const built =
				sub === "update"
					? graphifyLocal.updateGraph(cwd, { outDir })
					: graphifyLocal.buildGraph(cwd, { outDir });
			if (flags.json) {
				console.log(
					JSON.stringify(
						{
							graphFile: built.graphFile,
							reportFile: built.reportFile,
							stats: built.graph.stats,
						},
						null,
						2,
					),
				);
			} else {
				const s = built.graph.stats;
				const extra =
					sub === "update"
						? ` (reused=${s.reused}, hashHit=${s.reusedByHash}, reparsed=${s.reparsed}, removed=${s.removed})`
						: "";
				console.log(
					`Graph ${sub === "update" ? "updated" : "built"}: ${s.files} files, ${s.nodes} nodes, ${s.edges} edges in ${s.elapsedMs}ms${extra} -> ${built.graphFile}`,
				);
			}
			return;
		}

		const graph =
			graphifyLocal.loadGraph(cwd, { outDir }) ||
			graphifyLocal.buildGraph(cwd, { outDir, write: false }).graph;

		if (sub === "query") {
			const term = flags._.slice(1).join(" ");
			if (!term) {
				console.error(
					'Usage: shadibrain graph query "<term>" [--cwd DIR] [--limit N] [--json]',
				);
				process.exitCode = 1;
				return;
			}
			const res = graphifyLocal.queryGraph(graph, term, {
				limit:
					typeof flags.limit === "string" ? Number(flags.limit) : undefined,
			});
			console.log(
				flags.json
					? JSON.stringify(res, null, 2)
					: graphifyLocal.formatQuery(res),
			);
			return;
		}

		if (sub === "path") {
			const from = flags._[1];
			const to = flags._[2];
			if (!from || !to) {
				console.error(
					'Usage: shadibrain graph path "<from>" "<to>" [--undirected] [--cwd DIR] [--json]',
				);
				process.exitCode = 1;
				return;
			}
			const res = graphifyLocal.shortestPath(graph, from, to, {
				directed: !flags.undirected,
			});
			console.log(
				flags.json
					? JSON.stringify(res, null, 2)
					: graphifyLocal.formatPath(res),
			);
			process.exitCode = res.found ? 0 : 1;
			return;
		}

		if (sub === "explain") {
			const term = flags._.slice(1).join(" ");
			if (!term) {
				console.error(
					'Usage: shadibrain graph explain "<concept>" [--cwd DIR] [--json]',
				);
				process.exitCode = 1;
				return;
			}
			const res = graphifyLocal.explainConcept(graph, term);
			console.log(
				flags.json
					? JSON.stringify(res, null, 2)
					: graphifyLocal.formatExplain(res),
			);
			process.exitCode = res.found ? 0 : 1;
			return;
		}

		if (sub === "stats") {
			console.log(
				flags.json
					? JSON.stringify(graph.stats, null, 2)
					: `Graph stats: files=${graph.stats.files}, nodes=${graph.stats.nodes}, edges=${graph.stats.edges}`,
			);
			return;
		}

		console.error(
			`Unknown graph subcommand: ${sub} (expected build|query|path|explain|stats)`,
		);
		process.exitCode = 1;
		return;
	}

	if (cmd === "bench") {
		const benchScript = path.join(REPO_ROOT, "bench", "run-bench.js");
		const r = spawnSync(process.execPath, [benchScript, ...rest], {
			stdio: "inherit",
		});
		process.exitCode = r.status ?? 0;
		return;
	}

	if (cmd === "bench-e2e") {
		const e2eScript = path.join(REPO_ROOT, "bench", "run-e2e-traces.js");
		const r = spawnSync(process.execPath, [e2eScript, ...rest], {
			stdio: "inherit",
		});
		process.exitCode = r.status ?? 0;
		return;
	}

	if (cmd === "boost") {
		const cfg = loadConfig();
		const boostScript = path.join(REPO_ROOT, "boosters", "sb_boost.py");
		const r = spawnSync(
			cfg.boosters.pythonBin || "python",
			[boostScript, ...rest],
			{ stdio: "inherit" },
		);
		process.exitCode = pythonExitCode(r);
		return;
	}

	if (cmd === "mcp") {
		const cfg = loadConfig();
		const mcpScript = path.join(REPO_ROOT, "boosters", "sb_mcp_server.py");
		const r = spawnSync(cfg.boosters.pythonBin || "python", [mcpScript], {
			stdio: "inherit",
		});
		process.exitCode = pythonExitCode(r);
		return;
	}

	if (cmd === "route") {
		const taskClass = flags._[0] || "build";
		const res = pickRoute(taskClass);
		console.log(
			flags.json
				? JSON.stringify(res, null, 2)
				: `${res.taskClass}: ${res.selected.provider}/${res.selected.model} (effort=${res.selected.effort}, subagent=${res.selected.subagent})\n  When: ${res.when}`,
		);
		return;
	}

	if (cmd === "check-bash") {
		const command = flags._.join(" ");
		if (!command) {
			console.error('Usage: shadibrain check-bash "<command>" [--powershell]');
			process.exitCode = 1;
			return;
		}
		const verdict = classify(command, {
			powershell: Boolean(flags.powershell),
		});
		if (!verdict) {
			console.log("ALLOW");
		} else {
			console.log(`${verdict.decision.toUpperCase()}: ${verdict.reason}`);
			process.exitCode = verdict.decision === "deny" ? 2 : 0;
		}
		return;
	}

	if (cmd === "migrate") {
		const res = runMigrate(rest, { inheritStdio: true });
		if (res.error) console.error(`shadibrain migrate error: ${res.error}`);
		process.exitCode = res.status ?? 0;
		return;
	}

	if (cmd === "ledger") {
		const ledgerScript = path.join(REPO_ROOT, "src", "memory", "ledger.js");
		const r = spawnSync(process.execPath, [ledgerScript, ...rest], {
			stdio: "inherit",
		});
		process.exitCode = r.status ?? 0;
		return;
	}

	if (cmd === "scan") {
		const scanScript = path.join(REPO_ROOT, "src", "guards", "scan.js");
		const r = spawnSync(process.execPath, [scanScript, ...rest], {
			stdio: "inherit",
		});
		process.exitCode = r.status ?? 0;
		return;
	}

	if (cmd === "hosts") {
		const { detectHosts } = require("../src/core/host-detect");
		const hosts = detectHosts();
		if (flags.json) {
			console.log(JSON.stringify(hosts, null, 2));
		} else {
			for (const h of hosts) {
				console.log(`${h.installed ? "[installed]" : "[absent]   "} ${h.host} (${h.configDir})`);
			}
		}
		return;
	}

	if (cmd === "coordinator") {
		const { readState, reset } = require("../src/coordinator/coord-state");
		const { validateHandoff } = require("../src/coordinator/handoff-validator");
		const sub = rest[0] || "status";
		if (sub === "reset") {
			const s = reset();
			console.log(flags.json ? JSON.stringify(s, null, 2) : `coordinator reset (mode=${s.mode})`);
			return;
		}
		if (sub === "handoff-check" && rest[1]) {
			const fsMod = require("fs");
			const res = validateHandoff(fsMod.readFileSync(rest[1], "utf8"));
			console.log(JSON.stringify(res, null, 2));
			if (!res.valid) process.exitCode = 1;
			return;
		}
		const s = readState();
		console.log(flags.json ? JSON.stringify(s, null, 2) : `coordinator active=${s.active} mode=${s.mode}`);
		return;
	}

	if (cmd === "aep") {
		const aepMap = {
			build: "aep-build-policy.js",
			admit: "aep-admit.js",
			allow: "aep-allow.js",
			switch: "aep-switch.js",
			probe: "aep-probe.js",
			tail: "aep-journal-tail.js",
		};
		const sub = rest[0];
		const target = aepMap[sub];
		if (!target) {
			console.error(
				"Usage: shadibrain aep <build|admit|allow|switch|probe|tail> [args...]",
			);
			process.exitCode = 2;
			return;
		}
		const aepScript = path.join(REPO_ROOT, "src", "aep", target);
		const r = spawnSync(process.execPath, [aepScript, ...rest.slice(1)], {
			stdio: "inherit",
		});
		process.exitCode = r.status ?? 0;
		return;
	}

	if (cmd === "refine") {
		const refineScript = path.join(REPO_ROOT, "src", "core", "refine.js");
		const r = spawnSync(process.execPath, [refineScript, ...rest], {
			stdio: "inherit",
		});
		process.exitCode = r.status ?? 0;
		return;
	}

	if (cmd === "precommit") {
		const sub = flags._[0];
		const repoPath = flags._[1] || process.cwd();
		try {
			if (sub === "install") {
				const res = precommit.installHook(repoPath, flags.cmd, {
					chain: Boolean(flags.chain),
				});
				console.log(
					flags.json
						? JSON.stringify(res, null, 2)
						: res.chained
							? `chained into existing ${res.manager} hook: ${res.hookFile}\nbackup: ${res.backupFile}\ncommand: ${res.command}`
							: `installed: ${res.hookFile}\ncommand: ${res.command}\nBlocks a commit when the command fails. Skip once: git commit --no-verify. Remove: shadibrain precommit uninstall.`,
				);
				return;
			}
			if (sub === "uninstall") {
				const res = precommit.uninstallHook(repoPath);
				console.log(
					flags.json
						? JSON.stringify(res, null, 2)
						: res.removed
							? res.chained
								? `removed shadibrain chain block from ${res.hookFile} (existing hook preserved)`
								: `removed: ${res.hookFile}`
							: `no pre-commit hook at ${res.hookFile}, nothing to remove`,
				);
				return;
			}
			if (sub === "check") {
				const res = precommit.checkHook(repoPath);
				console.log(
					flags.json
						? JSON.stringify(res, null, 2)
						: res.ours || res.chained
							? `installed (${res.chained ? `chained with ${res.manager}` : "standalone"}): ${res.hookFile} (command: ${res.command})`
							: res.foreign
								? `foreign ${res.manager || "custom"} hook present: ${res.hookFile} (use --chain to append)`
								: `not installed (${res.hookFile})`,
				);
				process.exitCode = res.ours || res.chained ? 0 : 1;
				return;
			}
			console.error(
				'Usage: shadibrain precommit <install|uninstall|check> [repoPath] [--cmd "<test command>"] [--chain] [--json]',
			);
			process.exitCode = 2;
		} catch (err) {
			if (err instanceof precommit.PrecommitError) {
				console.error(err.message);
				process.exitCode = err.exitCode || 1;
				return;
			}
			throw err;
		}
		return;
	}

	console.error(`Unknown command: ${cmd}\n`);
	console.log(helpText());
	process.exitCode = 1;
}

main().catch((err) => {
	console.error(`shadibrain error: ${err.message}`);
	process.exitCode = 1;
});
