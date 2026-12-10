#!/usr/bin/env node

// shadibrain Prompt-Cache-Safe Skill Router Hook (SessionStart / SubagentStart).
// Injects a compact, byte-deterministic routing table (<=9,500 chars) so agents pick
// the right capability without bloating system prompts with full skill bodies.
// When boosters.dynamicSkillRouter is enabled on SubagentStart, narrows to the top-matching skills.

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { loadConfig, shadibrainHome } = require("./config");
const { readStdinAsync } = require("./lib");

const EVENTS = new Set(["SessionStart", "SubagentStart"]);
const DEFAULT_ROUTER_TEXT = [
	"# shadibrain Skill & Booster Router",
	"Route tasks to deterministic zero-token tools before spending LLM tokens:",
	"- Symbol lookup / find definition -> `shadibrain boost query <symbol>` (SQLite FTS5, <10ms, 0 tokens)",
	"- Impact / caller / test slicing -> `shadibrain boost blast [files]` (AST + git co-change, 0 tokens)",
	'- Pre-spawn worker context -> `shadibrain boost pack --brief "..."` (<=1,200 chars, 0 tokens)',
	"- API / schema drift check -> `shadibrain boost contracts diff` (AST + JSON schema, 0 tokens)",
	'- Knowledge / ADR search -> `shadibrain boost memory query "<term>"` (BM25 + RRF, 0 tokens)',
	"- Context bloat / hook check -> `shadibrain doctor` or `shadibrain budget`",
	"- Safety invariants: never bypass Bash Firewall; never hardcode secrets; cite real Verified: command outputs.",
].join("\n");

function loadRouterText(cfg) {
	const customFile = path.join(shadibrainHome(), "SKILL-ROUTER.md");
	let text = DEFAULT_ROUTER_TEXT;
	if (fs.existsSync(customFile)) {
		try {
			text = fs
				.readFileSync(customFile, "utf8")
				.replace(/^\uFEFF/, "")
				.replace(/\r\n/g, "\n")
				.trim();
		} catch {
			text = DEFAULT_ROUTER_TEXT;
		}
	}
	const presetLines = [];
	if (cfg.presets.designUnslop) {
		presetLines.push(
			"- Preset [design-unslop]: Write the 4-line pre-flight gate (Palette, Type, Radius, Spacing) before any UI/CSS/HTML/SVG edit.",
		);
	}
	if (cfg.presets.conciseSte) {
		presetLines.push(
			"- Preset [concise-ste]: Active voice, <=20 words per sentence, no filler, cite file:line.",
		);
	}
	if (cfg.presets.obsidianVault && cfg.memory.vaultDir) {
		presetLines.push(
			"- Preset [obsidian-vault]: Search local Markdown memory via `shadibrain boost memory query` before guessing past decisions.",
		);
	}
	return presetLines.length ? `${text}\n${presetLines.join("\n")}` : text;
}

function hookOutput(event, text) {
	return JSON.stringify({
		hookSpecificOutput: {
			hookEventName: event,
			additionalContext: text,
		},
	});
}

function emit(event, cfg) {
	const cap = cfg.budgets.hookOutputCapChars || 9500;
	const out = hookOutput(event, loadRouterText(cfg));
	if (out.length <= cap) {
		process.stdout.write(out);
		return true;
	}
	process.stderr.write(
		`shadibrain skill-router: output ${out.length} chars exceeds cap ${cap}; skipped\n`,
	);
	return false;
}

function emitDynamic(event, raw, cfg) {
	try {
		const matcher = path.resolve(
			__dirname,
			"..",
			"..",
			"boosters",
			"sb_skill_match.py",
		);
		if (!fs.existsSync(matcher)) return emit(event, cfg);
		const data = JSON.parse((raw || "{}").replace(/^\uFEFF/, ""));
		const promptText = String(
			data.prompt || data.description || data.agent_type || "",
		);
		if (!promptText.trim()) return emit(event, cfg);
		const args = [matcher, "--prompt", promptText, "--worker"];
		if (data.cwd) args.push("--cwd", String(data.cwd));
		const r = spawnSync(cfg.boosters.pythonBin || "python", args, {
			encoding: "utf8",
			timeout: 1500,
			windowsHide: true,
		});
		if (r.status === 0 && r.stdout && r.stdout.trim()) {
			const out = hookOutput(event, r.stdout.trim());
			if (out.length <= (cfg.budgets.hookOutputCapChars || 9500)) {
				process.stdout.write(out);
				return true;
			}
		}
	} catch {
		// Fall back to deterministic static router
	}
	return emit(event, cfg);
}

async function main() {
	const event = process.argv[2];
	if (process.env.SHADIBRAIN_SKILL_ROUTER === "0" || !EVENTS.has(event)) return;
	const cfg = loadConfig();
	if (
		event === "SubagentStart" &&
		cfg.boosters.enabled &&
		cfg.boosters.dynamicSkillRouter
	) {
		const raw = await readStdinAsync(1000);
		emitDynamic(event, raw, cfg);
	} else {
		emit(event, cfg);
	}
}

module.exports = { loadRouterText, hookOutput, DEFAULT_ROUTER_TEXT };

if (require.main === module) {
	main().catch(() => {
		process.exitCode = 0;
	});
}
