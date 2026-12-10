#!/usr/bin/env node

// shadibrain PostToolUse Runaway Loop Circuit Breaker hook wrapper.
// Calls boosters/sb_loop_breaker.py with normalized tool error / edit state.
// Warn at 3x identical errors; exit 2 (feedback block) at 4x identical errors or 5x edit thrash.

const path = require("path");
const { spawnSync } = require("child_process");
const { loadConfig } = require("../core/config");
const { readStdinAsync } = require("../core/lib");

async function main() {
	const cfg = loadConfig();
	if (!cfg.guards.loopBreaker || !cfg.boosters.enabled) return;

	const raw = (await readStdinAsync()).trim();
	if (!raw) return;
	let data;
	try {
		data = JSON.parse(raw.replace(/^\uFEFF/, ""));
	} catch {
		return;
	}

	const session = String(data.session_id || "default");
	const tool = String(data.tool_name || "");
	if (!tool) return;

	const inp = data.tool_input || {};
	const resp =
		typeof data.tool_response === "string"
			? data.tool_response
			: JSON.stringify(data.tool_response || "");

	const script = path.resolve(
		__dirname,
		"..",
		"..",
		"boosters",
		"sb_loop_breaker.py",
	);
	const args = [script, "--session", session, "--tool", tool];
	if (inp.file_path) args.push("--file", String(inp.file_path));
	if (inp.command) args.push("--command", String(inp.command));
	if (resp) args.push("--error", resp.slice(0, 2000));

	const r = spawnSync(cfg.boosters.pythonBin || "python", args, {
		encoding: "utf8",
		timeout: 2000,
		windowsHide: true,
	});
	if (r.error || r.status !== 0 || !r.stdout) return;

	try {
		const res = JSON.parse(r.stdout.trim());
		if (res.action === "block") {
			process.stderr.write(`[shadibrain loop-breaker] ${res.reason}\n`);
			process.exit(2);
		} else if (res.action === "warn") {
			process.stdout.write(
				JSON.stringify({
					systemMessage: `[shadibrain loop-breaker] ${res.reason}`,
				}),
			);
		}
	} catch {
		// Fail open on malformed booster response
	}
}

if (require.main === module) {
	main().catch(() => process.exit(0));
}
