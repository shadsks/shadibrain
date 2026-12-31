#!/usr/bin/env node

// shadibrain Context-Injection Budget Auditor.
// Measures every byte loaded unconditionally at Claude Code session start:
//   - CLAUDE.md + recursive @import chain (max 4 hops)
//   - Unconditional rules in ~/.claude/rules/*.md (files without path-scoped frontmatter)
//   - AGENTS.md, user command names, agent frontmatter descriptions, installed plugin counts
//   - Active shadibrain SessionStart hook outputs
// Estimates tokens (~4 chars/token) and checks against configurable warn/fail budgets.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { claudeDir, loadConfig } = require("./config");
const { hookOutput, loadRouterText } = require("./skill-router");
const { formatInject } = require("../memory/ledger");

function chars(file) {
	try {
		return fs.readFileSync(file, "utf8").length;
	} catch {
		return 0;
	}
}

function walk(dir, pred, out = []) {
	let entries;
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const e of entries) {
		const p = path.join(dir, e.name);
		let isDir = false;
		try {
			isDir = fs.statSync(p).isDirectory();
		} catch {
			continue;
		}
		if (isDir) walk(p, pred, out);
		else if (pred(p)) out.push(p);
	}
	return out;
}

function importChain(file, depth = 0, seen = new Set()) {
	if (depth > 4 || seen.has(file) || !fs.existsSync(file)) return [];
	seen.add(file);
	const text = fs.readFileSync(file, "utf8");
	const list = [{ file, chars: text.length }];
	for (const line of text.split(/\r?\n/)) {
		const m = line.trim().match(/^@(\S+)$/);
		if (!m) continue;
		const target = m[1].startsWith("~/")
			? path.join(os.homedir(), m[1].slice(2))
			: path.resolve(path.dirname(file), m[1]);
		list.push(...importChain(target, depth + 1, seen));
	}
	return list;
}

function isUnconditional(file) {
	try {
		const text = fs.readFileSync(file, "utf8");
		const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
		return !(fm && /\bpaths:/.test(fm[1]));
	} catch {
		return true;
	}
}

function frontmatterDescChars(file) {
	try {
		const text = fs.readFileSync(file, "utf8");
		const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
		if (!fm) return 0;
		const name = (fm[1].match(/^name:\s*(.*)$/m) || [, ""])[1];
		const desc = (fm[1].match(/^description:\s*(.*)$/m) || [, ""])[1];
		return name.length + desc.length;
	} catch {
		return 0;
	}
}

function measureHook(scriptPath, args = []) {
	if (!fs.existsSync(scriptPath)) return 0;
	try {
		const out = execFileSync(process.execPath, [scriptPath, ...args], {
			input: "{}",
			encoding: "utf8",
			timeout: 3000,
			windowsHide: true,
		});
		return out.length;
	} catch {
		return 0;
	}
}

function measureRouterInProcess(cfg) {
	try {
		const cap = cfg.budgets.hookOutputCapChars || 9500;
		const out = hookOutput("SessionStart", loadRouterText(cfg));
		return out.length <= cap ? out.length : 0;
	} catch {
		return 0;
	}
}

function measureLedgerInProcess(cfg) {
	try {
		const out = formatInject(process.cwd(), cfg);
		return typeof out === "string" ? out.length : 0;
	} catch {
		return 0;
	}
}

const isMd = (p) => p.endsWith(".md");
const sum = (arr) => arr.reduce((a, b) => a + b, 0);

function measure(opts = {}) {
	const baseDir = opts.claudeDir ? path.resolve(opts.claudeDir) : claudeDir();
	const cfg = opts.config || loadConfig();
	const chain = importChain(path.join(baseDir, "CLAUDE.md"));
	const ruleFiles = walk(path.join(baseDir, "rules"), isMd);
	const rulesUncond = ruleFiles.filter(isUnconditional);
	const userCommands = walk(path.join(baseDir, "commands"), isMd);
	const userAgents = walk(path.join(baseDir, "agents"), isMd);
	const skillsDir = path.join(baseDir, "skills");
	const userSkillDirs = fs.existsSync(skillsDir)
		? fs.readdirSync(skillsDir).filter((n) => {
				try {
					return fs.statSync(path.join(skillsDir, n)).isDirectory();
				} catch {
					return false;
				}
			}).length
		: 0;

	const useSubprocess =
		Boolean(opts.subprocessHooks) ||
		process.env.SHADIBRAIN_BUDGET_SUBPROCESS === "1";
	const routerScript = path.join(__dirname, "skill-router.js");
	const ledgerScript = path.join(__dirname, "..", "memory", "ledger.js");
	const hookRouterChars = opts.skipHooks
		? 0
		: useSubprocess
			? measureHook(routerScript, ["SessionStart"])
			: measureRouterInProcess(cfg);
	const hookLedgerChars = opts.skipHooks
		? 0
		: useSubprocess
			? measureHook(ledgerScript, ["inject"])
			: measureLedgerInProcess(cfg);

	const claudeMdChainTotal = sum(chain.map((c) => c.chars));
	const rulesAllChars = sum(ruleFiles.map(chars));
	const rulesUnconditionalChars = sum(rulesUncond.map(chars));
	const agentsMdChars = chars(path.join(baseDir, "AGENTS.md"));
	const userCommandNameChars = sum(
		userCommands.map(
			(f) => path.relative(path.join(baseDir, "commands"), f).length,
		),
	);
	const userAgentListingChars = sum(userAgents.map(frontmatterDescChars));

	const alwaysLoadedChars =
		claudeMdChainTotal +
		rulesUnconditionalChars +
		agentsMdChars +
		hookRouterChars +
		userCommandNameChars +
		userAgentListingChars;

	const sessionStartTotalChars = alwaysLoadedChars + hookLedgerChars;
	const estAlwaysTokens = Math.ceil(alwaysLoadedChars / 4);
	const estSessionTokens = Math.ceil(sessionStartTotalChars / 4);

	let status = "ok";
	if (alwaysLoadedChars > cfg.budgets.alwaysLoadedFailChars) status = "fail";
	else if (alwaysLoadedChars > cfg.budgets.alwaysLoadedWarnChars)
		status = "warn";

	return {
		claudeDir: baseDir,
		status,
		budgets: cfg.budgets,
		claudeMdChain: chain.map((c) => ({
			file: path.relative(baseDir, c.file),
			chars: c.chars,
		})),
		claudeMdChainTotal,
		rulesAllFiles: ruleFiles.length,
		rulesAllChars,
		rulesUnconditionalFiles: rulesUncond.map((f) => path.relative(baseDir, f)),
		rulesUnconditionalChars,
		agentsMdChars,
		hookRouterChars,
		hookLedgerChars,
		userCommandFiles: userCommands.length,
		userCommandNameChars,
		userSkillDirs,
		userAgentFiles: userAgents.length,
		userAgentListingChars,
		alwaysLoadedChars,
		sessionStartTotalChars,
		estAlwaysTokens,
		estSessionTokens,
	};
}

function formatReport(m) {
	const lines = [
		`shadibrain Context Budget Audit (${m.status.toUpperCase()})`,
		`Config Dir: ${m.claudeDir}`,
		"------------------------------------------------------------",
		`CLAUDE.md @import chain : ${String(m.claudeMdChainTotal).padStart(7)} chars (${m.claudeMdChain.length} files)`,
		`Unconditional rules     : ${String(m.rulesUnconditionalChars).padStart(7)} chars (${m.rulesUnconditionalFiles.length}/${m.rulesAllFiles} files)`,
		`AGENTS.md               : ${String(m.agentsMdChars).padStart(7)} chars`,
		`Skill router hook       : ${String(m.hookRouterChars).padStart(7)} chars (cap ${m.budgets.hookOutputCapChars})`,
		`Ledger inject hook      : ${String(m.hookLedgerChars).padStart(7)} chars (cap ${m.budgets.ledgerInjectCapChars})`,
		`Commands + Agents meta  : ${String(m.userCommandNameChars + m.userAgentListingChars).padStart(7)} chars (${m.userCommandFiles} cmds, ${m.userAgentFiles} agents, ${m.userSkillDirs} skills)`,
		"------------------------------------------------------------",
		`Always-loaded total     : ${String(m.alwaysLoadedChars).padStart(7)} chars (~${m.estAlwaysTokens} tokens)`,
		`SessionStart total      : ${String(m.sessionStartTotalChars).padStart(7)} chars (~${m.estSessionTokens} tokens)`,
		`Thresholds              : warn > ${m.budgets.alwaysLoadedWarnChars} chars | fail > ${m.budgets.alwaysLoadedFailChars} chars`,
	];
	return lines.join("\n");
}

module.exports = { measure, formatReport, importChain, isUnconditional };

if (require.main === module) {
	const asJson = process.argv.includes("--json");
	const m = measure();
	console.log(asJson ? JSON.stringify(m, null, 2) : formatReport(m));
	process.exitCode = m.status === "fail" ? 1 : 0;
}
