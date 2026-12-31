#!/usr/bin/env node

// shadibrain PostToolUse Runaway Loop Circuit Breaker hook.
// Pure-Node in-process implementation matching boosters/sb_loop_breaker.py state schema
// (eliminates ~100ms Python subprocess spawn on every Bash/Write/Edit PostToolUse event).
// Warn at 3x identical errors; exit 2 (feedback block) at 4x identical errors or 5x edit thrash.
// Resets cleanly when a test/build command succeeds.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { loadConfig, runtimeDir } = require("../core/config");
const { readStdinAsync } = require("../core/lib");

const WARN_STREAK = 3;
const BLOCK_STREAK = 4;
const FILE_THRASH_LIMIT = 5;

const EDIT_TOOLS = new Set([
	"Write",
	"Edit",
	"MultiEdit",
	"write_file",
	"edit_file",
]);
const EXEC_TOOLS = new Set(["Bash", "PowerShell", "run_command"]);

const NORM_RE =
	/(?:\b0x[0-9a-f]+\b|\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}[^\s]*|\bline\s+\d+\b|:\d+(?::\d+)?|\b\d{5,}\b)/gi;
const FAIL_RE =
	/(?:error:|failed|exception|traceback|assertionerror|not ok|exit code [1-9]|command failed|syntaxerror|typeerror|enoent)/i;
const TEST_CMD_RE =
	/\b(?:pytest|jest|vitest|cargo\s+test|go\s+test|node\s+--test|npm\s+test|pnpm\s+test|tsc|mypy|ruff|eslint|biome)\b/i;

function stateDir() {
	return path.join(runtimeDir(), "loop-breaker");
}

function cleanId(raw) {
	return String(raw || "default")
		.replace(/[^A-Za-z0-9._-]/g, "_")
		.slice(0, 80);
}

function stateFile(sessionId, agentId = "main") {
	return path.join(
		stateDir(),
		`${cleanId(sessionId)}-${cleanId(agentId)}.json`,
	);
}

function normalizeError(text) {
	const lines = String(text || "")
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	const picked = lines.filter((l) => FAIL_RE.test(l)).slice(0, 3);
	const chosen = picked.length ? picked : lines.slice(0, 2);
	const joined = chosen.join(" | ").slice(0, 300);
	return joined.replace(NORM_RE, "#").replace(/\s+/g, " ").trim().toLowerCase();
}

function defaultState() {
	return { errorStreaks: {}, fileEdits: {}, lastHash: null, updatedAt: 0 };
}

function loadState(filePath) {
	try {
		const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
		if (data && typeof data === "object" && !Array.isArray(data)) {
			if (!data.errorStreaks || typeof data.errorStreaks !== "object")
				data.errorStreaks = {};
			if (!data.fileEdits || typeof data.fileEdits !== "object")
				data.fileEdits = {};
			return data;
		}
	} catch {
		return defaultState();
	}
	return defaultState();
}

function saveState(filePath, state) {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	try {
		fs.writeFileSync(tmp, JSON.stringify(state), "utf8");
		fs.renameSync(tmp, filePath);
	} catch {
		try {
			fs.unlinkSync(tmp);
		} catch (unlinkErr) {
			void unlinkErr;
		}
	}
}

function observeTool(
	sessionId,
	toolName,
	toolInput = {},
	toolResponse = "",
	agentId = "main",
) {
	const inp = toolInput && typeof toolInput === "object" ? toolInput : {};
	const respText =
		typeof toolResponse === "string"
			? toolResponse
			: JSON.stringify(toolResponse || "");

	if (EDIT_TOOLS.has(toolName)) {
		const fp = String(inp.file_path || inp.Path || "")
			.trim()
			.toLowerCase();
		if (!fp) return { action: "ok" };
		const sf = stateFile(sessionId, agentId);
		const st = loadState(sf);
		st.updatedAt = Math.floor(Date.now() / 1000);
		const cnt = Number(st.fileEdits[fp] || 0) + 1;
		st.fileEdits[fp] = cnt;
		saveState(sf, st);
		if (
			cnt >= FILE_THRASH_LIMIT &&
			st.errorStreaks &&
			Object.keys(st.errorStreaks).length > 0
		) {
			return {
				action: "block",
				edits: cnt,
				reason: `LOOP BREAKER: edited ${path.basename(fp)} ${cnt}x without passing checks. Stop editing, inspect root cause, or escalate.`,
			};
		}
		return { action: "ok" };
	}

	const cmdStr = String(inp.command || inp.CommandLine || "");
	const isFail = FAIL_RE.test(respText);

	if (EXEC_TOOLS.has(toolName) && TEST_CMD_RE.test(cmdStr) && !isFail) {
		const sf = stateFile(sessionId, agentId);
		const st = loadState(sf);
		st.updatedAt = Math.floor(Date.now() / 1000);
		st.errorStreaks = {};
		st.fileEdits = {};
		st.lastHash = null;
		saveState(sf, st);
		return { action: "reset" };
	}

	// Fast path: clean non-test tool execution needs zero disk I/O
	if (!isFail) {
		return { action: "ok" };
	}

	const sf = stateFile(sessionId, agentId);
	const st = loadState(sf);
	st.updatedAt = Math.floor(Date.now() / 1000);

	const norm = normalizeError(respText);
	const sigHash = crypto
		.createHash("sha256")
		.update(`${toolName}:${norm}`)
		.digest("hex")
		.slice(0, 12);
	const streak = Number(st.errorStreaks[sigHash] || 0) + 1;
	st.errorStreaks[sigHash] = streak;
	st.lastHash = sigHash;
	saveState(sf, st);

	if (streak >= BLOCK_STREAK) {
		return {
			action: "block",
			streak,
			sig: sigHash,
			reason: `LOOP BREAKER (${streak}x identical failure in ${toolName}): '${norm.slice(0, 120)}'. Halt retries, summarize blocker, and change approach.`,
		};
	}
	if (streak >= WARN_STREAK) {
		return {
			action: "warn",
			streak,
			sig: sigHash,
			reason: `LOOP BREAKER WARNING (${streak}x same error in ${toolName}): '${norm.slice(0, 120)}'. Next identical failure will block.`,
		};
	}
	return { action: "ok", streak, sig: sigHash };
}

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

	const res = observeTool(
		session,
		tool,
		inp,
		resp.slice(0, 2000),
		String(data.agent_id || "main"),
	);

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
}

module.exports = {
	observeTool,
	normalizeError,
	cleanId,
	stateFile,
	WARN_STREAK,
	BLOCK_STREAK,
	FILE_THRASH_LIMIT,
};

if (require.main === module) {
	main().catch(() => process.exit(0));
}
