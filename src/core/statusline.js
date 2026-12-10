#!/usr/bin/env node
// shadibrain terminal statusline renderer: combines Claude Code stdin context,
// live git branch telemetry, context-injection budget status, optional provider/cache
// telemetry bar, and optional plugin statusline hooks. Zero runtime dependencies.

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { claudeDir, runtimeDir, loadConfig } = require("./config");
const { measure } = require("./budget");
const { projectName, readStdinAsync } = require("./lib");

function readGitBranchFromFile(startDir) {
	let dir = path.resolve(startDir || process.cwd());
	for (;;) {
		const gitPath = path.join(dir, ".git");
		if (fs.existsSync(gitPath)) {
			try {
				let headFile = path.join(gitPath, "HEAD");
				const st = fs.statSync(gitPath);
				if (st.isFile()) {
					const ptr = fs.readFileSync(gitPath, "utf8").trim();
					const match = /^gitdir:\s*(.+)$/i.exec(ptr);
					if (match) {
						headFile = path.resolve(dir, match[1].trim(), "HEAD");
					}
				}
				const head = fs.readFileSync(headFile, "utf8").trim();
				if (head.startsWith("ref:")) {
					return {
						root: dir,
						branch: head.replace(/^ref:\s*refs\/heads\//, "").trim(),
					};
				}
				return { root: dir, branch: head.slice(0, 7) };
			} catch (err) {
				return { root: dir, branch: "", error: err.message };
			}
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return { root: "", branch: "" };
}

function readGitTelemetry(cwd, opts = {}) {
	const base = readGitBranchFromFile(cwd);
	if (!base.root) {
		return { inRepo: false, branch: "", dirty: false };
	}
	let dirty = false;
	if (opts.checkDirty !== false) {
		const r = spawnSync(
			"git",
			["status", "--porcelain", "--untracked-files=no"],
			{
				cwd: base.root,
				encoding: "utf8",
				timeout: opts.gitTimeoutMs || 400,
				windowsHide: true,
			},
		);
		if (r.status === 0 && typeof r.stdout === "string") {
			dirty = r.stdout.trim().length > 0;
		}
	}
	return { inRepo: true, branch: base.branch, dirty };
}

function findPluginStatusline(baseClaudeDir, pluginName = "concise-ste") {
	const base = baseClaudeDir || claudeDir();
	const pluginRoot = path.join(
		base,
		"plugins",
		"cache",
		pluginName,
		pluginName,
	);
	let entries;
	try {
		entries = fs.readdirSync(pluginRoot, { withFileTypes: true });
	} catch (err) {
		void err;
		return null;
	}
	const candidates = [
		path.join("src", "hooks", `${pluginName}-statusline.mjs`),
		path.join("src", "hooks", `${pluginName}-statusline.js`),
		path.join("src", "hooks", `${pluginName}-statusline.ps1`),
		path.join("src", "hooks", `${pluginName}-statusline.sh`),
	];
	let bestPath = null;
	let bestMtime = -1;
	for (const ent of entries) {
		if (!ent.isDirectory()) continue;
		for (const rel of candidates) {
			const candidate = path.join(pluginRoot, ent.name, rel);
			try {
				const st = fs.statSync(candidate);
				if (st.isFile() && st.mtimeMs > bestMtime) {
					bestMtime = st.mtimeMs;
					bestPath = candidate;
				}
			} catch (err) {
				void err;
			}
		}
	}
	return bestPath;
}

function readTelemetryBar(rtDir, nowMs = Date.now()) {
	const dir = rtDir || runtimeDir();
	const parts = [];

	const healthFile = path.join(dir, "provider-health.json");
	if (fs.existsSync(healthFile)) {
		try {
			const data = JSON.parse(fs.readFileSync(healthFile, "utf8"));
			if (data && data.providers && data.pools) {
				const poolNames = Object.keys(data.pools);
				for (const poolName of poolNames) {
					const members = Array.isArray(data.pools[poolName])
						? data.pools[poolName].filter((m) => data.providers[m])
						: [];
					if (!members.length) continue;
					members.sort(
						(a, b) =>
							(data.providers[a].priority || 5) -
								(data.providers[b].priority || 5) || a.localeCompare(b),
					);
					const tokens = [];
					for (const id of members) {
						const p = data.providers[id];
						if (p.status === "DISABLED") continue;
						const short = p.short || id;
						const resetMs = p.resetAt ? Date.parse(p.resetAt) : NaN;
						if (
							p.status === "COOLDOWN" &&
							(!Number.isFinite(resetMs) || resetMs > nowMs)
						) {
							const mins = Number.isFinite(resetMs)
								? Math.max(1, Math.floor((resetMs - nowMs) / 60000))
								: 0;
							const rem =
								mins >= 60
									? `${Math.floor(mins / 60)}h${mins % 60}m`
									: mins
										? `${mins}m`
										: "?";
							tokens.push(`${short}:CD(${rem})`);
						} else {
							const pct = Math.round(
								Math.max(Number(p.burn5hPct) || 0, Number(p.burn7dPct) || 0),
							);
							tokens.push(
								`${short}:${pct}%${p.status === "NEAR_LIMIT" ? "!" : ""}`,
							);
						}
					}
					if (tokens.length) parts.push(tokens.join(" "));
				}
			}
		} catch (err) {
			void err;
		}
	}

	const telFile = path.join(dir, "booster-telemetry.json");
	if (fs.existsSync(telFile)) {
		try {
			const tel = JSON.parse(fs.readFileSync(telFile, "utf8"));
			if (tel && typeof tel.cacheHitPct === "number") {
				parts.push(`cache:${Math.round(tel.cacheHitPct)}%`);
			}
		} catch (err) {
			void err;
		}
	}

	return parts.length ? `[${parts.join(" | ")}]` : "";
}

function parseHookInput(raw) {
	if (!raw || !String(raw).trim()) return {};
	try {
		const parsed = JSON.parse(String(raw));
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch (err) {
		void err;
		return {};
	}
}

function collectSnapshot(opts = {}) {
	const hook =
		opts.hook && typeof opts.hook === "object"
			? opts.hook
			: parseHookInput(opts.stdinText);
	const cwd =
		opts.cwd ||
		hook.cwd ||
		(hook.workspace && hook.workspace.current_dir) ||
		process.cwd();
	const cfg = opts.config || loadConfig(opts.configPath);
	const git = readGitTelemetry(cwd, {
		checkDirty: opts.checkDirty,
		gitTimeoutMs: opts.gitTimeoutMs,
	});
	const budgetReport = measure({
		claudeDir: opts.claudeDir,
		config: cfg,
		skipHooks: opts.skipHooks !== false,
	});
	const telemetryBar = readTelemetryBar(opts.runtimeDir, opts.nowMs);
	const model =
		(hook.model && (hook.model.display_name || hook.model.id)) ||
		(typeof hook.model === "string" ? hook.model : "");
	const ctxUsedPct =
		hook.context_window &&
		typeof hook.context_window.used_percentage === "number"
			? Math.round(hook.context_window.used_percentage)
			: null;

	return {
		profile: cfg.profile,
		project: projectName(cwd),
		git,
		model,
		contextUsedPct: ctxUsedPct,
		budget: {
			estTokens: budgetReport.estAlwaysTokens,
			estSessionTokens: budgetReport.estSessionTokens,
			totalChars: budgetReport.alwaysLoadedChars,
			status: budgetReport.status,
		},
		telemetryBar,
	};
}

function formatStatusline(snapshot, opts = {}) {
	const width = Number(opts.width) || process.stdout.columns || 100;
	const compact = opts.compact === true || width < 80;
	const segments = [];

	const projPart =
		snapshot.git && snapshot.git.branch
			? `${snapshot.project}@${snapshot.git.branch}${snapshot.git.dirty ? "*" : ""}`
			: snapshot.project;
	segments.push(`sb:${snapshot.profile}`);
	segments.push(projPart);

	if (snapshot.model && !compact) {
		segments.push(snapshot.model);
	}
	if (typeof snapshot.contextUsedPct === "number") {
		segments.push(`ctx:${snapshot.contextUsedPct}%`);
	}

	const budgetTag =
		snapshot.budget.status === "ok"
			? `inj:${snapshot.budget.estTokens}t`
			: `inj:${snapshot.budget.estTokens}t(${snapshot.budget.status.toUpperCase()})`;
	segments.push(budgetTag);

	if (snapshot.telemetryBar && !compact) {
		segments.push(snapshot.telemetryBar);
	}

	let line = segments.join(" | ");
	if (opts.maxWidth && line.length > opts.maxWidth && opts.maxWidth > 6) {
		line = `${line.slice(0, opts.maxWidth - 3)}...`;
	}
	return line;
}

async function runStatusline(opts = {}) {
	let stdinText = opts.stdinText;
	if (stdinText === undefined && !process.stdin.isTTY) {
		stdinText = await readStdinAsync(250);
	}
	const snapshot = collectSnapshot({ ...opts, stdinText });
	const line = formatStatusline(snapshot, opts);
	return { line, snapshot };
}

if (require.main === module) {
	const args = process.argv.slice(2);
	const asJson = args.includes("--json");
	const compact = args.includes("--compact");
	runStatusline({ compact })
		.then(({ line, snapshot }) => {
			if (asJson) {
				process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
			} else {
				process.stdout.write(`${line}\n`);
			}
		})
		.catch((err) => {
			process.stderr.write(`shadibrain statusline: ${err.message}\n`);
		});
}

module.exports = {
	readGitBranchFromFile,
	readGitTelemetry,
	findPluginStatusline,
	readTelemetryBar,
	parseHookInput,
	collectSnapshot,
	formatStatusline,
	runStatusline,
};
