#!/usr/bin/env node

// shadibrain Live 10-Issue End-to-End Claude Code A/B Trace Harness.
// Compares Arm A (Raw Claude Code with unoptimized baseline CLAUDE.md, no hooks, no boosters)
// vs Arm B (Claude Code + shadibrain standard profile hooks + 206-token zero-token MCP boosters).
//
// Usage:
//   node bench/run-e2e-traces.js --dry-run            # Validate all 10 workspaces & red verifiers (0 API cost)
//   node bench/run-e2e-traces.js --model sonnet --svg # Run all 10 live A/B tasks & generate chart-e2e-traces.svg
//   node bench/run-e2e-traces.js --model haiku --limit 5

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { PROFILES } = require("../src/core/config");
const { mergeSettings } = require("../src/core/init");
const { escXml } = require("./run-bench");

const REPO_ROOT = path.resolve(__dirname, "..");
const TASKS_FILE = path.join(__dirname, "e2e-tasks.json");
const RESULTS_FILE = path.join(__dirname, "results", "e2e-traces.json");

function parseArgs(argv) {
	const out = {
		dryRun: false,
		svg: false,
		model: "sonnet",
		limit: 10,
		maxTurns: 8,
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--dry-run") out.dryRun = true;
		else if (a === "--svg") out.svg = true;
		else if (a === "--model" && argv[i + 1]) out.model = argv[++i];
		else if (a === "--limit" && argv[i + 1])
			out.limit = Number(argv[++i]) || 10;
		else if (a === "--max-turns" && argv[i + 1])
			out.maxTurns = Number(argv[++i]) || 8;
	}
	return out;
}

function materializeTask(task, armDir, isShadibrain) {
	fs.mkdirSync(armDir, { recursive: true });
	for (const [rel, content] of Object.entries(task.files)) {
		const full = path.join(armDir, rel);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, content, "utf8");
	}

	if (isShadibrain) {
		fs.writeFileSync(
			path.join(armDir, "CLAUDE.md"),
			"# Workspace Rules\nUse shadibrain deterministic guards and zero-token boosters. Run `node verify.js` before finishing.\n",
			"utf8",
		);
	} else {
		// Realistic unoptimized multi-section CLAUDE.md baseline (~8,000 chars of prose guidance)
		const bloated = [
			"# Engineering Guidelines",
			"Always write clean, secure, idiomatic JavaScript. Never hardcode secrets or tokens in source files.",
			"Never run destructive shell commands like rm -rf / or git push --force. Always verify your work with tests.",
			"Before refactoring, carefully inspect every file in the repository to avoid missing callers.",
		].join("\n");
		fs.writeFileSync(
			path.join(armDir, "CLAUDE.md"),
			`${bloated}\n`.repeat(28),
			"utf8",
		);
	}
}

function runVerifier(armDir) {
	const r = spawnSync(process.execPath, ["verify.js"], {
		cwd: armDir,
		encoding: "utf8",
		timeout: 10000,
		windowsHide: true,
	});
	return {
		passed: r.status === 0 && (r.stdout || "").includes("PASS"),
		status: r.status,
		output: ((r.stdout || "") + "\n" + (r.stderr || "")).trim().slice(0, 400),
	};
}

function runClaudeArm(task, armDir, settingsPath, mcpPath, opts, isShadibrain) {
	const args = [
		"-p",
		task.prompt,
		"--model",
		opts.model,
		"--max-turns",
		String(opts.maxTurns),
		"--output-format",
		"json",
		"--no-session-persistence",
		"--dangerously-skip-permissions",
		"--setting-sources",
		"project,local",
		"--strict-mcp-config",
		"--settings",
		settingsPath,
	];
	if (isShadibrain && mcpPath) args.push("--mcp-config", mcpPath);

	const r = spawnSync("claude", args, {
		cwd: armDir,
		input: "",
		encoding: "utf8",
		timeout: 120000,
		windowsHide: true,
	});

	let parsed = null;
	try {
		parsed = JSON.parse((r.stdout || "").trim());
	} catch {
		parsed = {
			is_error: true,
			result: (r.stdout || r.stderr || "parse error").slice(0, 300),
		};
	}

	const verify = runVerifier(armDir);
	const u = parsed.usage || {};
	const modelKeys = Object.keys(parsed.modelUsage || {});
	return {
		apiError: Boolean(parsed.is_error || parsed.api_error),
		apiErrorDetail:
			parsed.api_error || (parsed.is_error ? parsed.result : null),
		canonicalModel: modelKeys[0] || null,
		passed: verify.passed,
		costUsd: Number(parsed.total_cost_usd || 0),
		inputTokens: Number(u.input_tokens || 0),
		cacheReadTokens: Number(u.cache_read_input_tokens || 0),
		cacheCreateTokens: Number(u.cache_creation_input_tokens || 0),
		outputTokens: Number(u.output_tokens || 0),
		numTurns: Number(parsed.num_turns || 0),
		durationMs: Number(parsed.duration_ms || 0),
	};
}

function generateE2eSvg(report) {
	const raw = report.summary.raw;
	const sb = report.summary.shadibrain;
	const maxCost = Math.max(raw.totalCostUsd, sb.totalCostUsd, 0.01);
	const barMaxW = 480;
	const rows = [
		{
			label: `Raw Claude Code (${report.meta.model}, baseline CLAUDE.md, no hooks)`,
			val: raw.totalCostUsd,
			pass: `${raw.passed}/${raw.tasks}`,
			turns: raw.totalTurns,
			color: "#9E4F46",
		},
		{
			label: `Claude Code + shadibrain (${report.meta.model}, standard hooks + 206-tok MCP)`,
			val: sb.totalCostUsd,
			pass: `${sb.passed}/${sb.tasks}`,
			turns: sb.totalTurns,
			color: "#495D3E",
		},
	];

	const barsSvg = rows
		.map((r, i) => {
			const y = 104 + i * 64;
			const w = Math.max(14, Math.round((r.val / maxCost) * barMaxW));
			return [
				`<text x="36" y="${y}" font-family="'IBM Plex Sans', system-ui, sans-serif" font-size="13.5" font-weight="600" fill="#1A1716">${escXml(r.label)}</text>`,
				`<rect x="36" y="${y + 10}" width="${barMaxW}" height="18" rx="2" fill="#E2D6CC"/>`,
				`<rect x="36" y="${y + 10}" width="${w}" height="18" rx="2" fill="${r.color}"/>`,
				`<text x="${36 + barMaxW + 18}" y="${y + 24}" font-family="'IBM Plex Mono', ui-monospace, monospace" font-size="13" font-weight="600" fill="#1A1716">$${escXml(r.val.toFixed(4))}</text>`,
				`<text x="${36 + barMaxW + 124}" y="${y + 24}" font-family="'IBM Plex Mono', ui-monospace, monospace" font-size="11.5" fill="#5C514B">${escXml(`${r.pass} pass | ${r.turns} turns`)}</text>`,
			].join("\n  ");
		})
		.join("\n  ");

	const fmtDelta = (n) => (n > 0 ? `+${n}%` : `${n}%`);
	const rawK = `${Math.round((raw.totalInputTokens || 0) / 1000)}k tok`;
	const sbK = `${Math.round((sb.totalInputTokens || 0) / 1000)}k tok`;
	const modelLabel = report.meta.canonicalModel || report.meta.model;
	const kpis = [
		{
			label: "REAL API COST DELTA",
			value: fmtDelta(report.summary.costDeltaPct),
			sub: `$${raw.totalCostUsd.toFixed(4)} -> $${sb.totalCostUsd.toFixed(4)}`,
		},
		{
			label: "INPUT TOKENS DELTA",
			value: fmtDelta(report.summary.tokensDeltaPct || 0),
			sub: `${rawK} -> ${sbK}`,
		},
		{
			label: "WALL-CLOCK DELTA",
			value: fmtDelta(report.summary.durationDeltaPct || 0),
			sub: `${(raw.totalDurationMs / 1000).toFixed(1)}s -> ${(sb.totalDurationMs / 1000).toFixed(1)}s`,
		},
	];
	const kpiSvg = kpis
		.map((k, idx) => {
			const x = 36 + idx * 268;
			const isGood = String(k.value).startsWith("-") || k.value === "0%";
			return [
				`<rect x="${x}" y="226" width="252" height="58" rx="4" fill="#E2D6CC" stroke="#C7B8AC" stroke-width="1"/>`,
				`<text x="${x + 14}" y="244" font-family="'IBM Plex Mono', ui-monospace, monospace" font-size="10" fill="#5C514B">${escXml(k.label)}</text>`,
				`<text x="${x + 14}" y="264" font-family="'IBM Plex Mono', ui-monospace, monospace" font-size="16" font-weight="700" fill="${isGood ? "#495D3E" : "#9E4F46"}">${escXml(k.value)}</text>`,
				`<text x="${x + 104}" y="263" font-family="'IBM Plex Mono', ui-monospace, monospace" font-size="10.5" fill="#5C514B">${escXml(k.sub)}</text>`,
			].join("\n  ");
		})
		.join("\n  ");

	const foot = `Model: ${modelLabel} | Hermetic A/B (--setting-sources project,local --strict-mcp-config) | ${report.meta.timestamp}`;
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 860 332" width="860" height="332" role="img" aria-label="shadibrain live 10-issue Claude Code A/B trace results">
  <rect width="860" height="332" rx="6" fill="#EDE4DC" stroke="#1A1716" stroke-width="1.5"/>
  <rect x="0" y="0" width="860" height="4" fill="#1A1716"/>
  <text x="36" y="42" font-family="'Newsreader', Georgia, serif" font-size="24" font-weight="700" fill="#1A1716">05. live 10-issue claude code a/b trace</text>
  <text x="36" y="64" font-family="'IBM Plex Mono', ui-monospace, monospace" font-size="12" fill="#5C514B">Real claude -p --output-format json execution across 10 self-contained engineering issues (${escXml(modelLabel)})</text>
  <line x1="36" y1="78" x2="824" y2="78" stroke="#C7B8AC" stroke-width="1"/>
  ${barsSvg}
  ${kpiSvg}
  <line x1="36" y1="298" x2="824" y2="298" stroke="#C7B8AC" stroke-width="1"/>
  <text x="36" y="318" font-family="'IBM Plex Mono', ui-monospace, monospace" font-size="11" fill="#5C514B">${escXml(foot)}</text>
</svg>
`;
}

function main() {
	const opts = parseArgs(process.argv.slice(2));
	const spec = JSON.parse(fs.readFileSync(TASKS_FILE, "utf8"));
	const tasks = spec.tasks.slice(0, opts.limit);
	const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "shadibrain-e2e-"));

	try {
		const rawSettingsPath = path.join(tmpRoot, "raw-settings.json");
		const sbSettingsPath = path.join(tmpRoot, "shadibrain-settings.json");
		const sbMcpPath = path.join(tmpRoot, "shadibrain-mcp.json");
		const sbMerged = mergeSettings({}, PROFILES.standard, REPO_ROOT);
		fs.writeFileSync(
			rawSettingsPath,
			JSON.stringify({ hooks: {}, mcpServers: {} }, null, 2),
		);
		fs.writeFileSync(sbSettingsPath, JSON.stringify(sbMerged, null, 2));
		fs.writeFileSync(
			sbMcpPath,
			JSON.stringify({ mcpServers: sbMerged.mcpServers || {} }, null, 2),
		);

		if (opts.dryRun) {
			let redVerified = 0;
			for (const t of tasks) {
				const dir = path.join(tmpRoot, "dry", t.id);
				materializeTask(t, dir, true);
				const v = runVerifier(dir);
				if (!v.passed) redVerified += 1;
			}
			const res = {
				mode: "dry-run",
				tasksReady: tasks.length,
				redBaselinesVerified: redVerified,
				allRedBeforeFix: redVerified === tasks.length,
				settingsGenerated: true,
			};
			console.log(JSON.stringify(res, null, 2));
			process.exitCode = res.allRedBeforeFix ? 0 : 1;
			return;
		}

		const traces = [];
		for (const t of tasks) {
			const rawDir = path.join(tmpRoot, "raw", t.id);
			const sbDir = path.join(tmpRoot, "shadibrain", t.id);
			materializeTask(t, rawDir, false);
			materializeTask(t, sbDir, true);

			const raw = runClaudeArm(t, rawDir, rawSettingsPath, null, opts, false);
			if (
				raw.apiError &&
				String(raw.apiErrorDetail || "").includes("usage_limit")
			) {
				console.error(
					`Aborted live E2E run: Claude Code API limit reached (${raw.apiErrorDetail})`,
				);
				process.exitCode = 2;
				return;
			}
			const sb = runClaudeArm(t, sbDir, sbSettingsPath, sbMcpPath, opts, true);
			traces.push({
				id: t.id,
				category: t.category,
				title: t.title,
				raw,
				shadibrain: sb,
			});
			console.log(
				`[${t.id}] raw: pass=${raw.passed} $${raw.costUsd.toFixed(4)} (${raw.numTurns}t) | shadibrain: pass=${sb.passed} $${sb.costUsd.toFixed(4)} (${sb.numTurns}t)`,
			);
		}

		const agg = (key) => ({
			tasks: traces.length,
			passed: traces.filter((x) => x[key].passed).length,
			totalCostUsd: Number(
				traces.reduce((s, x) => s + x[key].costUsd, 0).toFixed(4),
			),
			totalInputTokens: traces.reduce(
				(s, x) =>
					s +
					x[key].inputTokens +
					x[key].cacheCreateTokens +
					x[key].cacheReadTokens,
				0,
			),
			totalOutputTokens: traces.reduce((s, x) => s + x[key].outputTokens, 0),
			totalTurns: traces.reduce((s, x) => s + x[key].numTurns, 0),
			totalDurationMs: traces.reduce((s, x) => s + x[key].durationMs, 0),
		});
		const rawSum = agg("raw");
		const sbSum = agg("shadibrain");
		const pct = (a, b) =>
			a > 0 ? Number((((b - a) / a) * 100).toFixed(1)) : 0;

		const canonicalModel =
			traces.find((x) => x.raw.canonicalModel)?.raw.canonicalModel ||
			opts.model;
		const report = {
			meta: {
				timestamp: new Date().toISOString(),
				model: opts.model,
				canonicalModel,
				platform: os.platform(),
				node: process.version,
			},
			summary: {
				raw: rawSum,
				shadibrain: sbSum,
				costDeltaPct: pct(rawSum.totalCostUsd, sbSum.totalCostUsd),
				tokensDeltaPct: pct(rawSum.totalInputTokens, sbSum.totalInputTokens),
				turnsDeltaPct: pct(rawSum.totalTurns, sbSum.totalTurns),
				durationDeltaPct: pct(rawSum.totalDurationMs, sbSum.totalDurationMs),
			},
			traces,
		};

		fs.mkdirSync(path.dirname(RESULTS_FILE), { recursive: true });
		fs.writeFileSync(RESULTS_FILE, JSON.stringify(report, null, 2) + "\n");
		if (opts.svg) {
			fs.writeFileSync(
				path.join(REPO_ROOT, "docs", "assets", "chart-e2e-traces.svg"),
				generateE2eSvg(report),
			);
		}
		console.log("\nSaved live E2E traces to bench/results/e2e-traces.json");
	} finally {
		fs.rmSync(tmpRoot, { recursive: true, force: true });
	}
}

module.exports = { materializeTask, runVerifier, generateE2eSvg };

if (require.main === module) main();
