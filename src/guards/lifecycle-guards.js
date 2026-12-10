#!/usr/bin/env node

// shadibrain Lifecycle Guards (PreToolUse / UserPromptSubmit / SubagentStop).
// Commands:
//   prompt        UserPromptSubmit  -> Go-Gate state update + optional Design Anti-Slop hint
//   write-guard   PreToolUse Write|Edit|MultiEdit -> DLP secret write blocker + optional preset gates (design-unslop, no-em-dash)
//   spawn-guard   PreToolUse Agent|Task -> Go-Gate enforcement before autonomous worker spawns
//   verify-stop   SubagentStop -> Flags worker reports missing deterministic Verified: output
//
// Zero external dependencies. Fails open on malformed stdin (logs to stderr, exits 0).

const fs = require("fs");
const path = require("path");
const { loadConfig, runtimeDir } = require("../core/config");
const { atomicWrite, detectSecrets, readStdinAsync } = require("../core/lib");
const { checkDesignWrite } = require("../../presets/design-unslop/gate");

const GO_RE =
	/\b(go|do\s+it|proceed|ship\s+it|build\s+it|ready|execute|start|continue|finish\s+(?:it|all|them))\b/gi;
const NEGATED_RE =
	/\b(?:no(?:\s+need\s+to)?\s+|(?:not|never|cannot|(?:do|does|did|ca|wo|is|are|should|would)n['\u2019]?t|do\s+not)[,\s]+)(?:(?:yet|just|even|ever|really|quite)[,\s]+)*$/i;
const GO_ELSEWHERE_RE = /^\s+(?:back|over|through)\b/i;
const CONTINUE_TALK_RE = /^\s+(?:to|discussing|explaining|thinking)\b/i;

function hasGoWord(text) {
	for (const m of String(text || "").matchAll(GO_RE)) {
		if (NEGATED_RE.test(text.slice(0, m.index))) continue;
		if (
			/^go$/i.test(m[0]) &&
			GO_ELSEWHERE_RE.test(text.slice(m.index + m[0].length))
		)
			continue;
		if (
			/^continue$/i.test(m[0]) &&
			CONTINUE_TALK_RE.test(text.slice(m.index + m[0].length))
		)
			continue;
		return true;
	}
	return false;
}

function isGoPrompt(text) {
	const s = String(text || "").trim();
	return Boolean(s) && hasGoWord(s) && !s.endsWith("?");
}

function gateFile(sessionId) {
	const clean = String(sessionId || "default")
		.replace(/[^A-Za-z0-9._-]/g, "_")
		.slice(0, 64);
	return path.join(runtimeDir(), "sessions", `${clean}-gate.json`);
}

function readGateState(sessionId) {
	try {
		const parsed = JSON.parse(fs.readFileSync(gateFile(sessionId), "utf8"));
		return {
			gate: parsed.gate === "open" ? "open" : "closed",
			updatedAt: Number(parsed.updatedAt) || 0,
		};
	} catch {
		return { gate: "closed", updatedAt: 0 };
	}
}

function writeGateState(sessionId, gate) {
	atomicWrite(
		gateFile(sessionId),
		JSON.stringify({ gate, updatedAt: Date.now() }),
	);
}

function denyPreToolUse(reason) {
	return {
		hookSpecificOutput: {
			hookEventName: "PreToolUse",
			permissionDecision: "deny",
			permissionDecisionReason: reason,
		},
	};
}

function extractWriteContent(data) {
	const inp = data?.tool_input || {};
	const chunks = [];
	if (typeof inp.content === "string") chunks.push(inp.content);
	if (typeof inp.new_string === "string") chunks.push(inp.new_string);
	if (Array.isArray(inp.edits)) {
		for (const e of inp.edits) {
			if (typeof e?.new_string === "string") chunks.push(e.new_string);
		}
	}
	return chunks.join("\n");
}

function evaluatePrompt(data, cfg) {
	const sessionId = data?.session_id || "default";
	const prompt = String(data?.prompt || "");
	const notes = [];

	if (cfg.guards.goGate && prompt) {
		const nextGate = isGoPrompt(prompt) ? "open" : "closed";
		writeGateState(sessionId, nextGate);
	}

	if (
		cfg.presets.designUnslop &&
		/\b(ui|frontend|landing\s+page|dashboard|css|tailwind|svg|html|component|redesign|layout)\b/i.test(
			prompt,
		)
	) {
		notes.push(
			"[shadibrain preset:design-unslop] Visual task detected. Output the 4-line pre-flight gate (Palette, Type, Radius, Spacing) before writing UI code.",
		);
	}

	if (cfg.presets.conciseSte) {
		notes.push(
			"[shadibrain preset:concise-ste] Concise mode active: active voice, <=20 words per sentence, cite file:line.",
		);
	}

	if (!notes.length) return null;
	return {
		hookSpecificOutput: {
			hookEventName: "UserPromptSubmit",
			additionalContext: notes.join("\n"),
		},
	};
}

function evaluateWrite(data, cfg) {
	const filePath = String(
		data?.tool_input?.file_path || data?.tool_input?.path || "",
	);
	const content = extractWriteContent(data);
	if (!content) return null;

	// 1. Core DLP Write Guard (blocks credentials before they touch disk)
	if (cfg.guards.dlpWriteGuard) {
		const isTestOrExample =
			/(?:^|\/)(?:tests?|fixtures?|examples?|docs)(?:\/|$)/i.test(
				filePath.replace(/\\/g, "/"),
			);
		if (!isTestOrExample) {
			const hits = detectSecrets(content);
			if (hits.length) {
				const ids = [...new Set(hits.map((h) => h.id))].join(", ");
				return denyPreToolUse(
					`shadibrain dlp-guard: blocked hardcoded secret (${ids}) in ${path.basename(filePath) || "write"}. Read secrets from environment variables or a secret manager.`,
				);
			}
		}
	}

	// 2. Opt-in Design Anti-Slop preset gate
	if (cfg.presets.designUnslop && filePath) {
		const slopReason = checkDesignWrite(filePath, content);
		if (slopReason) {
			return denyPreToolUse(`shadibrain preset:design-unslop: ${slopReason}`);
		}
	}

	// 3. Opt-in U+2014 em-dash preset gate
	if (cfg.presets.noEmDash && content.includes("\u2014")) {
		return denyPreToolUse(
			`shadibrain preset:no-em-dash: U+2014 em dash blocked in ${path.basename(filePath) || "write"}. Use a colon, comma, period, or parentheses.`,
		);
	}

	return null;
}

function evaluateSpawn(data, cfg) {
	if (!cfg.guards.goGate) return null;
	const sessionId = data?.session_id || "default";
	const subType = String(data?.tool_input?.subagent_type || "").toLowerCase();
	// Read-only research/explore agents are always allowed without waiting for a go-word
	if (["explore", "plan", "gather", "research", "check"].includes(subType))
		return null;

	const state = readGateState(sessionId);
	if (state.gate !== "open") {
		return denyPreToolUse(
			'shadibrain go-gate: autonomous build worker blocked until the user gives an explicit go-word (e.g., "go", "proceed", "build it"). Present the plan first.',
		);
	}
	return null;
}

function evaluateStop(data, cfg) {
	if (!cfg.guards.verificationGate) return null;
	const msg = String(
		data?.last_assistant_message || data?.message || "",
	).trim();
	if (!msg || msg.length < 40) return null;
	const claimsDone =
		/\b(implemented|fixed|updated|created|refactored|completed|done)\b/i.test(
			msg,
		);
	const hasVerify =
		/\b(Verified:|exit code 0|passed|tests? pass|npm test|pytest|node --test)\b/i.test(
			msg,
		);
	if (claimsDone && !hasVerify) {
		return {
			systemMessage:
				"[shadibrain verify-gate] Completion report claims code changes without deterministic verification output. Run a real test/check command and include a Verified: line.",
		};
	}
	return null;
}

async function main() {
	const mode = process.argv[2] || "";
	const cfg = loadConfig();
	const raw = (await readStdinAsync()).trim();
	if (!raw) return;
	let data;
	try {
		data = JSON.parse(raw.replace(/^\uFEFF/, ""));
	} catch (e) {
		process.stderr.write(
			`shadibrain lifecycle-guards: ${e.message} (call allowed)\n`,
		);
		return;
	}

	let out = null;
	if (mode === "prompt") out = evaluatePrompt(data, cfg);
	else if (mode === "write-guard") out = evaluateWrite(data, cfg);
	else if (mode === "spawn-guard") out = evaluateSpawn(data, cfg);
	else if (mode === "verify-stop") out = evaluateStop(data, cfg);

	if (out) process.stdout.write(JSON.stringify(out));
}

module.exports = {
	hasGoWord,
	isGoPrompt,
	evaluatePrompt,
	evaluateWrite,
	evaluateSpawn,
	evaluateStop,
};

if (require.main === module) {
	main().catch((e) => {
		process.stderr.write(`shadibrain lifecycle-guards: ${e.message}\n`);
		process.exitCode = 0;
	});
}
