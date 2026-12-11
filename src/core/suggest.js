#!/usr/bin/env node
// shadibrain contextual next-action advisor and offline repeated-sequence skill miner.
// Combines git repository state inspection, context-budget health, and offline n-gram
// mining over logs/actions.jsonl (+ .1) to emit deterministic ranked suggestions.
// Zero runtime dependencies.

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { claudeDir, shadibrainHome, loadConfig } = require("./config");
const { measure } = require("./budget");
const { atomicWrite, projectName } = require("./lib");

const MIN_STEPS = 3;
const MAX_STEPS = 5;
const MIN_REPEATS = 5;
const MIN_SESSIONS = 2;
const MAX_ITEMS = 15;
const MAX_CANDIDATES = 500;
const SEP = " > ";

function defaultLogsDir() {
	return path.join(shadibrainHome(), "logs");
}

function readActions(dir = defaultLogsDir()) {
	const bySession = new Map();
	let total = 0;
	for (const name of ["actions.jsonl.1", "actions.jsonl"]) {
		let text = "";
		try {
			text = fs.readFileSync(path.join(dir, name), "utf8");
		} catch (err) {
			if (err.code === "ENOENT") continue;
			throw err;
		}
		for (const line of text.split(/\r?\n/)) {
			if (!line.trim()) continue;
			let record;
			try {
				record = JSON.parse(line);
			} catch {
				continue;
			}
			if (!record || !record.tool) continue;
			const sessionKey = String(record.session || "default");
			const steps = bySession.get(sessionKey) || [];
			steps.push(
				record.head ? `${record.tool}:${record.head}` : String(record.tool),
			);
			bySession.set(sessionKey, steps);
			total++;
		}
	}
	return { bySession, total };
}

function countSequences(bySession, opts = {}) {
	const minSteps = opts.minSteps || MIN_STEPS;
	const maxSteps = opts.maxSteps || MAX_STEPS;
	const minRepeats = opts.minRepeats || MIN_REPEATS;
	const minSessions = opts.minSessions || MIN_SESSIONS;
	const counts = new Map();

	for (const [session, steps] of bySession) {
		for (let n = minSteps; n <= maxSteps; n++) {
			for (let i = 0; i + n <= steps.length; i++) {
				const seq = steps.slice(i, i + n);
				if (new Set(seq).size === 1) continue;
				const key = seq.join(SEP);
				const entry = counts.get(key) || {
					key,
					steps: n,
					total: 0,
					sessions: new Set(),
				};
				entry.total++;
				entry.sessions.add(session);
				counts.set(key, entry);
			}
		}
	}

	return [...counts.values()].filter(
		(c) => c.total >= minRepeats && c.sessions.size >= minSessions,
	);
}

function compareByCountThenSteps(a, b) {
	return b.total - a.total || b.steps - a.steps || a.key.localeCompare(b.key);
}

function compareByStepsThenCount(a, b) {
	return b.steps - a.steps || b.total - a.total || a.key.localeCompare(b.key);
}

function pickItems(candidates, opts = {}) {
	const maxCandidates = opts.maxCandidates || MAX_CANDIDATES;
	const maxItems = opts.maxItems || MAX_ITEMS;
	const top = [...candidates]
		.sort(compareByCountThenSteps)
		.slice(0, maxCandidates);
	const longestFirst = top.sort(compareByStepsThenCount);
	const kept = [];

	for (const c of longestFirst) {
		const subsumed = kept.some(
			(k) => k.total >= c.total && k.key.includes(c.key),
		);
		if (!subsumed) kept.push(c);
	}

	return kept.sort(compareByCountThenSteps).slice(0, maxItems);
}

function renderSkillSuggestions(items, total, sessions, opts = {}) {
	const minSteps = opts.minSteps || MIN_STEPS;
	const maxSteps = opts.maxSteps || MAX_STEPS;
	const minRepeats = opts.minRepeats || MIN_REPEATS;
	const minSessions = opts.minSessions || MIN_SESSIONS;
	const stamp = opts.now || new Date().toISOString();
	const head = [
		"# Skill Suggestions",
		"",
		`Generated ${stamp} from ${total} logged actions in ${sessions} sessions.`,
		`A sequence of ${minSteps} to ${maxSteps} steps repeating at least ${minRepeats} times across ${minSessions}+ sessions is a strong candidate for a reusable skill.`,
		"",
	];
	const body = items.length
		? items.map((c) => `- ${c.total}x in ${c.sessions.size} sessions: ${c.key}`)
		: ["No repeated sequences yet."];
	return `${head.concat(body).join("\n")}\n`;
}

function mineSkillSuggestions(dir = defaultLogsDir(), opts = {}) {
	const { bySession, total } = readActions(dir);
	const rawItems = pickItems(countSequences(bySession, opts), opts);
	const file = path.join(dir, "skill-suggestions.md");
	const markdown = renderSkillSuggestions(
		rawItems,
		total,
		bySession.size,
		opts,
	);
	const shouldWrite = opts.write !== false;
	if (shouldWrite) {
		atomicWrite(file, markdown);
	}
	const items = rawItems.map((c) => ({
		key: c.key,
		steps: c.steps,
		total: c.total,
		sessions: c.sessions.size,
	}));
	return {
		file,
		written: shouldWrite,
		total,
		sessions: bySession.size,
		items,
		markdown,
	};
}

function parseBranchHeader(headerLine) {
	const text = headerLine.replace(/^##\s*/, "").trim();
	const aheadMatch = /ahead (\d+)/.exec(text);
	const behindMatch = /behind (\d+)/.exec(text);
	const detached =
		text.startsWith("HEAD (no branch)") ||
		text.startsWith("No commits yet on ");
	let branch = text
		.split("...")[0]
		.replace(/^No commits yet on /, "")
		.trim();
	if (text.startsWith("HEAD (no branch)")) branch = "HEAD";
	return {
		branch,
		detached: text.startsWith("HEAD (no branch)"),
		unborn: text.startsWith("No commits yet on "),
		ahead: aheadMatch ? Number(aheadMatch[1]) : 0,
		behind: behindMatch ? Number(behindMatch[1]) : 0,
		rawDetached: detached,
	};
}

function parsePorcelain(output) {
	const lines = String(output || "")
		.split(/\r?\n/)
		.filter(Boolean);
	let branchInfo = {
		branch: "",
		detached: false,
		unborn: false,
		ahead: 0,
		behind: 0,
	};
	let staged = 0;
	let unstaged = 0;
	let untracked = 0;
	let conflicts = 0;

	for (const line of lines) {
		if (line.startsWith("## ")) {
			branchInfo = parseBranchHeader(line);
			continue;
		}
		if (line.startsWith("?? ")) {
			untracked++;
			continue;
		}
		const x = line[0] || " ";
		const y = line[1] || " ";
		if (
			x === "U" ||
			y === "U" ||
			(x === "A" && y === "A") ||
			(x === "D" && y === "D")
		) {
			conflicts++;
			continue;
		}
		if (x !== " ") staged++;
		if (y !== " ") unstaged++;
	}

	const dirty = staged > 0 || unstaged > 0 || untracked > 0 || conflicts > 0;
	return {
		...branchInfo,
		staged,
		unstaged,
		untracked,
		conflicts,
		dirty,
		clean: !dirty,
	};
}

function detectTestCommand(rootDir) {
	const pkgFile = path.join(rootDir, "package.json");
	if (fs.existsSync(pkgFile)) {
		try {
			const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
			if (pkg.scripts && pkg.scripts.test) return "npm test";
		} catch {
			// Fall through to directory inspection
		}
		if (fs.existsSync(path.join(rootDir, "tests"))) {
			return "node --test tests/*.test.js";
		}
	}
	if (
		fs.existsSync(path.join(rootDir, "pyproject.toml")) ||
		fs.existsSync(path.join(rootDir, "pytest.ini"))
	) {
		return "pytest";
	}
	return "";
}

function inspectRepoState(cwd = process.cwd(), opts = {}) {
	const targetDir = path.resolve(cwd || process.cwd());
	const rev = spawnSync("git", ["rev-parse", "--show-toplevel"], {
		cwd: targetDir,
		encoding: "utf8",
		timeout: opts.gitTimeoutMs || 1500,
		windowsHide: true,
	});

	if (rev.error || rev.status !== 0) {
		return {
			inRepo: false,
			root: targetDir,
			project: projectName(targetDir),
			branch: "",
			detached: false,
			unborn: false,
			ahead: 0,
			behind: 0,
			staged: 0,
			unstaged: 0,
			untracked: 0,
			conflicts: 0,
			dirty: false,
			clean: true,
			testCommand: detectTestCommand(targetDir),
		};
	}

	const root = path.resolve((rev.stdout || "").trim() || targetDir);
	const statusRes = spawnSync("git", ["status", "--porcelain=v1", "-b"], {
		cwd: root,
		encoding: "utf8",
		timeout: opts.gitTimeoutMs || 1500,
		windowsHide: true,
	});
	const parsed = parsePorcelain(statusRes.status === 0 ? statusRes.stdout : "");

	return {
		inRepo: true,
		root,
		project: projectName(root),
		...parsed,
		testCommand: detectTestCommand(root),
	};
}

function rankSuggestions(context, opts = {}) {
	const { repo, budget, mined } = context;
	const limit = opts.limit && opts.limit > 0 ? opts.limit : 5;
	const list = [];

	if (repo.inRepo && repo.conflicts > 0) {
		list.push({
			id: "resolve-conflicts",
			score: 100,
			category: "git",
			title: `Resolve ${repo.conflicts} merge conflict(s) before running hooks or commits`,
			command: "git status --short",
			reason: "Unmerged paths block clean commits and test verification.",
		});
	}

	if (repo.inRepo && repo.detached) {
		list.push({
			id: "detached-head",
			score: 90,
			category: "git",
			title: "Switch off detached HEAD onto a named branch",
			command: "git switch -c work/detached-recovery",
			reason: "Commits made on detached HEAD are easy to orphan.",
		});
	}

	if (budget && budget.status === "fail") {
		list.push({
			id: "fix-budget",
			score: 85,
			category: "budget",
			title: `Reduce always-loaded prompt injection (${budget.alwaysLoadedChars} chars exceeds fail threshold)`,
			command: "shadibrain budget",
			reason: "High unconditional injection increases token burn every turn.",
		});
	}

	if (repo.inRepo && repo.staged + repo.unstaged > 0 && repo.testCommand) {
		list.push({
			id: "run-tests-dirty",
			score: 80,
			category: "verify",
			title: `Run project tests for ${repo.staged + repo.unstaged} modified file(s)`,
			command: repo.testCommand,
			reason: "Deterministic test pass before staging or committing changes.",
		});
	}

	if (repo.inRepo && repo.unstaged > 0) {
		list.push({
			id: "review-diff",
			score: 72,
			category: "git",
			title: `Review ${repo.unstaged} unstaged change(s) before staging`,
			command: "git diff --stat",
			reason:
				"Confirm every modified line traces directly to the current task.",
		});
	}

	if (
		repo.inRepo &&
		repo.staged > 0 &&
		repo.unstaged === 0 &&
		repo.conflicts === 0
	) {
		list.push({
			id: "commit-staged",
			score: 68,
			category: "git",
			title: `Commit ${repo.staged} staged change(s) with a conventional message`,
			command: "git diff --cached --stat",
			reason: "Staged set is clean with zero unstaged edits remaining.",
		});
	}

	if (budget && budget.status === "warn") {
		list.push({
			id: "trim-budget",
			score: 65,
			category: "budget",
			title: `Audit context budget (${budget.alwaysLoadedChars} chars in warning range)`,
			command: "shadibrain budget",
			reason:
				"Move optional instructions into on-demand presets or manual-only skills.",
		});
	}

	if (repo.inRepo && repo.untracked > 0) {
		list.push({
			id: "triage-untracked",
			score: 60,
			category: "git",
			title: `Triage ${repo.untracked} untracked file(s) (stage or ignore)`,
			command: "git status --short --untracked-files=all",
			reason:
				"Untracked artifacts can hide unfinished files or leak scratch output.",
		});
	}

	if (repo.inRepo && repo.ahead > 0 && repo.conflicts === 0) {
		list.push({
			id: "push-ahead",
			score: 58,
			category: "git",
			title: `Push ${repo.ahead} local commit(s) ahead of upstream on ${repo.branch}`,
			command: `git push origin ${repo.branch || "main"}`,
			reason:
				"Local verified commits have not been synced to the remote branch yet.",
		});
	}

	if (repo.inRepo && repo.behind > 0) {
		list.push({
			id: "pull-behind",
			score: 55,
			category: "git",
			title: `Sync ${repo.behind} upstream commit(s) behind remote`,
			command: "git pull --ff-only",
			reason: "Pulling fast-forward updates avoids unnecessary rebase drift.",
		});
	}

	if (mined && mined.items && mined.items.length > 0) {
		const top = mined.items[0];
		list.push({
			id: "promote-skill",
			score: 52,
			category: "skills",
			title: `Promote repeated ${top.steps}-step workflow (${top.total}x across ${top.sessions} sessions) into a skill`,
			command: "shadibrain suggest --mine --write",
			reason: `Top pattern: ${top.key}`,
		});
	}

	if (!repo.inRepo) {
		list.push({
			id: "init-git",
			score: 45,
			category: "git",
			title: "Initialize a git repository to enable full repo-state guardrails",
			command: "git init",
			reason: "Current working directory is not inside a git worktree.",
		});
	}

	if (repo.inRepo && repo.clean) {
		list.push({
			id: "check-ledger",
			score: 40,
			category: "workflow",
			title:
				"Working tree is clean: inspect active project task ledger for next item",
			command: "shadibrain ledger list",
			reason:
				"Resume the next tracked task without re-reading prior transcripts.",
		});
	}

	list.push({
		id: "run-doctor",
		score: 30,
		category: "health",
		title: "Verify hooks, prompt-cache stability, and local boosters",
		command: "shadibrain doctor",
		reason:
			"Baseline diagnostic check across Claude Code settings and runtime tools.",
	});

	if (repo.inRepo && repo.clean && (!mined || mined.total === 0)) {
		list.push({
			id: "mine-actions",
			score: 25,
			category: "skills",
			title:
				"Inspect offline action logs for recurring multi-step tool workflows",
			command: "shadibrain suggest --mine",
			reason:
				"No action logs found yet; repeated tool sequences surface here once logged.",
		});
	}

	return list
		.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
		.slice(0, limit);
}

function advise(opts = {}) {
	const cwd = path.resolve(opts.cwd || process.cwd());
	const logsDir = opts.logsDir ? path.resolve(opts.logsDir) : defaultLogsDir();
	const cfg = opts.config || loadConfig();
	const repo = opts.repo || inspectRepoState(cwd, opts);

	let budget = opts.budget || null;
	if (!budget && opts.includeBudget !== false) {
		try {
			budget = measure({
				claudeDir: opts.claudeDir ? path.resolve(opts.claudeDir) : claudeDir(),
				config: cfg,
				skipHooks: true,
			});
		} catch {
			budget = null;
		}
	}

	const mined = mineSkillSuggestions(logsDir, {
		...opts,
		write: Boolean(opts.write),
	});
	const suggestions = rankSuggestions({ repo, budget, mined }, opts);

	return {
		project: repo.project,
		cwd,
		repo,
		budget: budget
			? {
					status: budget.status,
					alwaysLoadedChars: budget.alwaysLoadedChars,
					estAlwaysTokens: budget.estAlwaysTokens,
				}
			: null,
		mined: {
			file: mined.file,
			written: mined.written,
			total: mined.total,
			sessions: mined.sessions,
			items: mined.items,
		},
		suggestions,
	};
}

function formatSuggestions(result) {
	const repo = result.repo || {};
	const state = !repo.inRepo
		? "no-git"
		: repo.clean
			? "clean"
			: `dirty(staged=${repo.staged}, unstaged=${repo.unstaged}, untracked=${repo.untracked}${repo.conflicts ? `, conflicts=${repo.conflicts}` : ""})`;
	const header = [
		`shadibrain suggest | project=${result.project} | branch=${repo.branch || "none"} | state=${state}`,
		"====================================================================",
	];

	const lines = result.suggestions.length
		? result.suggestions.map(
				(s, idx) =>
					`${idx + 1}. [${s.category.toUpperCase()} | score=${s.score}] ${s.title}\n   cmd: ${s.command}\n   why: ${s.reason}`,
			)
		: ["No suggestions available."];

	if (result.mined && result.mined.items && result.mined.items.length > 0) {
		lines.push("");
		lines.push(
			`Mined repeated sequences (${result.mined.items.length} from ${result.mined.total} actions across ${result.mined.sessions} sessions):`,
		);
		for (const item of result.mined.items.slice(0, 5)) {
			lines.push(
				`  - ${item.total}x in ${item.sessions} sessions: ${item.key}`,
			);
		}
		if (result.mined.written) {
			lines.push(`  Written to: ${result.mined.file}`);
		}
	}

	return header.concat(lines).join("\n");
}

function runSuggestCli(argv = process.argv.slice(2)) {
	const opts = {
		mine: false,
		write: false,
		json: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--mine") opts.mine = true;
		else if (a === "--write") opts.write = true;
		else if (a === "--json") opts.json = true;
		else if (a === "--no-budget") opts.includeBudget = false;
		else if (a === "--cwd" && argv[i + 1]) opts.cwd = argv[++i];
		else if (a === "--logs" && argv[i + 1]) opts.logsDir = argv[++i];
		else if (a === "--claude-dir" && argv[i + 1]) opts.claudeDir = argv[++i];
		else if (a === "--limit" && argv[i + 1]) opts.limit = Number(argv[++i]);
	}

	if (opts.mine) {
		const mined = mineSkillSuggestions(opts.logsDir || defaultLogsDir(), {
			write: opts.write,
		});
		if (opts.json) {
			console.log(JSON.stringify(mined, null, 2));
		} else if (opts.write) {
			console.log(
				`${mined.items.length} suggestion(s) written to ${mined.file}`,
			);
		} else {
			console.log(mined.markdown.trimEnd());
		}
		return mined;
	}

	const res = advise(opts);
	console.log(
		opts.json ? JSON.stringify(res, null, 2) : formatSuggestions(res),
	);
	return res;
}

if (require.main === module) {
	runSuggestCli();
}

module.exports = {
	MIN_STEPS,
	MAX_STEPS,
	MIN_REPEATS,
	MIN_SESSIONS,
	MAX_ITEMS,
	MAX_CANDIDATES,
	SEP,
	defaultLogsDir,
	readActions,
	countSequences,
	pickItems,
	renderSkillSuggestions,
	mineSkillSuggestions,
	parsePorcelain,
	inspectRepoState,
	rankSuggestions,
	advise,
	formatSuggestions,
	runSuggestCli,
};
