#!/usr/bin/env node
// shadibrain SessionEnd / PreCompact hook.
// Streams Claude Code JSONL transcripts (zero LLM calls), strips secrets via 15-pattern DLP,
// never stores command arguments or file bodies, and writes one idempotent markdown note per session:
//   - Vault mode:      <vault>/References/sessions/<project>/<YYYY-MM-DD> <session8>.md (+ Daily link)
//   - Standalone mode: <shadibrainHome>/memory/sessions/<project>/<YYYY-MM-DD> <session8>.md
// Manual usage: node src/core/session-capture.js --transcript FILE [--cwd DIR] [--session ID] [--out-dir DIR]
// Fails open: any error logs to stderr and exits 0.

const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { loadConfig, shadibrainHome } = require("./config");
const {
	vaultDir,
	dateOf,
	projectName,
	cleanName,
	withLock,
	atomicWrite,
	readStdinSync,
	redact,
} = require("./lib");

const PROMPT_MAX = 300;
const OUTCOME_MAX = 200;
const LIST_MAX = 200;
const DEFAULT_MAX_SESSIONS = 50;
const TASK_RE = /^(T\d+[a-z]*):\s*(.*)/;
const OUTCOME_RE = /(?:^|>)\W*Outcome\b[^\n<]*/im;
const SHELL_NOISE = new Set([
	"cd",
	"export",
	"set",
	"for",
	"do",
	"done",
	"if",
	"then",
	"else",
	"fi",
	"while",
]);
const EDIT_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const SKIP_PROMPT_RE =
	/^<(system-reminder|task-notification|command-|local-command|tools-used|hook|user-prompt)|^\[Request interrupted|^Caveat:/;

function squash(s, max) {
	const t = String(s).replace(/\s+/g, " ").trim();
	return t.length > max ? `${t.slice(0, max)}...` : t;
}

function textOf(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return null;
	const parts = content
		.filter((b) => b && b.type === "text" && typeof b.text === "string")
		.map((b) => b.text);
	return parts.length ? parts.join("\n") : null;
}

function resultText(block) {
	return typeof block.content === "string"
		? block.content
		: textOf(block.content) || "";
}

// First token of each command on the first line. Command arguments never leave this function.
function commandHeads(cmd) {
	const heads = [];
	const line = String(cmd)
		.split("\n")[0]
		.replace(/"[^"]*"|'[^']*'/g, "")
		.replace(/["'].*$/, "");
	for (const seg of line.split(/&&|\|\||[;|]/)) {
		const toks = seg.trim().split(/\s+/);
		let i = 0;
		while (
			i < toks.length &&
			(/^[A-Za-z_]\w*=/.test(toks[i]) ||
				["do", "then", "else"].includes(toks[i]))
		) {
			i++;
		}
		if (toks[i] === "rtk") i++;
		const t = toks[i];
		if (!t || !/^[\w.\\/:~-]+$/.test(t)) continue;
		const name = path
			.basename(t.replace(/\\/g, "/"))
			.replace(/\.(exe|cmd|bat)$/i, "");
		if (name && !SHELL_NOISE.has(name)) heads.push(name);
	}
	return heads;
}

function noteOutcome(tasks, toolUseId, text) {
	const t = tasks.get(toolUseId);
	const m = t && OUTCOME_RE.exec(text);
	if (m) {
		t.outcome = squash(m[0].replace(/^\W*Outcome\W*/i, ""), OUTCOME_MAX);
	}
}

function handleAssistant(content, s) {
	if (!Array.isArray(content)) return;
	for (const b of content) {
		if (!b || b.type !== "tool_use" || !b.input) continue;
		const inp = b.input;
		if (b.name === "Agent" || b.name === "Task") {
			const m = TASK_RE.exec(String(inp.description || ""));
			if (m) {
				s.tasks.set(b.id, { id: m[1], desc: squash(m[2], 120), outcome: "" });
			}
		} else if (EDIT_TOOLS.has(b.name)) {
			const p = inp.file_path || inp.notebook_path;
			if (p) s.files.add(String(p));
		} else if ((b.name === "Bash" || b.name === "PowerShell") && inp.command) {
			for (const h of commandHeads(inp.command)) {
				s.heads.set(h, (s.heads.get(h) || 0) + 1);
			}
		} else if (b.name === "Skill" && inp.skill) {
			const key = String(inp.skill);
			s.skills.set(key, (s.skills.get(key) || 0) + 1);
		}
	}
}

function handleUser(o, s) {
	const c = o.message && o.message.content;
	if (Array.isArray(c)) {
		for (const b of c) {
			if (b && b.type === "tool_result") {
				noteOutcome(s.tasks, b.tool_use_id, resultText(b));
			}
		}
	}
	if (o.isMeta || o.isSidechain) return;
	const text = textOf(c);
	if (!text) return;
	const trimmed = text.trim();
	if (trimmed.startsWith("<task-notification>")) {
		const id = /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(trimmed);
		if (id) noteOutcome(s.tasks, id[1], trimmed);
		return;
	}
	if (!trimmed || SKIP_PROMPT_RE.test(trimmed)) return;
	s.prompts.push(squash(trimmed, PROMPT_MAX));
}

// Streams JSONL line-by-line; cheap substring checks skip non-user/assistant records.
async function parseTranscript(file) {
	const s = {
		prompts: [],
		tasks: new Map(),
		files: new Set(),
		heads: new Map(),
		skills: new Map(),
		first: "",
		last: "",
		sessionId: "",
		cwd: "",
	};
	const rl = readline.createInterface({
		input: fs.createReadStream(file),
		crlfDelay: Infinity,
	});
	for await (const line of rl) {
		const i = line.indexOf('"timestamp":"');
		if (i >= 0) {
			const ts = line.slice(i + 13, i + 37).split('"')[0];
			if (!s.first) s.first = ts;
			s.last = ts;
		}
		const isUser = line.includes('"type":"user"');
		if (!isUser && !line.includes('"type":"assistant"')) continue;
		let o;
		try {
			o = JSON.parse(line);
		} catch (err) {
			void err;
			continue;
		}
		if (!s.sessionId && o.sessionId) s.sessionId = o.sessionId;
		if (!s.cwd && o.cwd) s.cwd = o.cwd;
		if (o.type === "user") handleUser(o, s);
		else if (o.type === "assistant") {
			handleAssistant(o.message && o.message.content, s);
		}
	}
	return s;
}

function formatDuration(first, last) {
	const ms = Date.parse(last) - Date.parse(first);
	if (!(ms >= 0)) return "0m";
	const m = Math.round(ms / 60000);
	return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
}

function formatList(items, fmt) {
	if (!items.length) return ["- none"];
	const out = items.slice(0, LIST_MAX).map(fmt);
	if (items.length > LIST_MAX) {
		out.push(`- (+${items.length - LIST_MAX} more)`);
	}
	return out;
}

function renderSessionNote(s, project, session, created) {
	const byId = new Map();
	for (const t of s.tasks.values()) {
		const prev = byId.get(t.id);
		byId.set(t.id, {
			...t,
			outcome: t.outcome || (prev && prev.outcome) || "",
		});
	}
	const heads = [...s.heads].sort((a, b) => b[1] - a[1]);
	const skills = [...s.skills].sort((a, b) => b[1] - a[1]);
	return [
		"---",
		"categories:",
		'  - "[[ShadiBrain]]"',
		`project: ${project}`,
		`session: ${session}`,
		`created: ${created}`,
		`duration: ${formatDuration(s.first, s.last)}`,
		"---",
		`# Session ${session.slice(0, 8)} (${project})`,
		"",
		"## User prompts",
		"",
		...formatList(s.prompts, (p, i) => `${i + 1}. ${p}`),
		"",
		"## Task ids",
		"",
		...formatList(
			[...byId.values()],
			(t) =>
				`- ${t.id}: ${t.desc}${t.outcome ? `\n  - outcome: ${t.outcome}` : ""}`,
		),
		"",
		"## Files written or edited",
		"",
		...formatList([...s.files], (f) => `- ${f}`),
		"",
		"## Command heads",
		"",
		...formatList(heads, ([h, n]) => `- ${h} (${n})`),
		"",
		"## Skills used",
		"",
		...formatList(skills, ([k, n]) => `- ${k} (${n})`),
		"",
	].join("\n");
}

function linkFromDaily(vault, date, name) {
	const daily = path.join(vault, "Daily", `${date}.md`);
	const link = `- [[${name}]]`;
	withLock(daily, () => {
		let text;
		if (fs.existsSync(daily)) {
			text = fs.readFileSync(daily, "utf8");
		} else {
			const tpl = path.join(vault, "Templates", "Daily Note Template.md");
			text = fs.existsSync(tpl) ? fs.readFileSync(tpl, "utf8") : "";
		}
		if (text.includes(`[[${name}]]`)) return;
		atomicWrite(
			daily,
			`${text}${text && !text.endsWith("\n") ? "\n" : ""}${link}\n`,
		);
	});
}

function rotateProjectSessions(projectDir, maxSessions = DEFAULT_MAX_SESSIONS) {
	if (!maxSessions || maxSessions <= 0 || !fs.existsSync(projectDir)) return [];
	let entries;
	try {
		entries = fs
			.readdirSync(projectDir)
			.filter((name) => name.endsWith(".md"))
			.map((name) => {
				const full = path.join(projectDir, name);
				const st = fs.statSync(full);
				return { name, full, mtimeMs: st.mtimeMs };
			})
			.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
	} catch (err) {
		void err;
		return [];
	}
	const removed = [];
	for (const old of entries.slice(maxSessions)) {
		try {
			fs.unlinkSync(old.full);
			removed.push(old.full);
		} catch (err) {
			void err;
		}
	}
	return removed;
}

function parseArgs(argv) {
	const a = {};
	for (let i = 0; i < argv.length; i++) {
		if (argv[i].startsWith("--")) {
			const key = argv[i].slice(2);
			const next = argv[i + 1];
			if (next && !next.startsWith("--")) {
				a[key] = next;
				i++;
			} else {
				a[key] = true;
			}
		}
	}
	return a;
}

async function captureSession(opts = {}) {
	const cfg = opts.config || loadConfig(opts.configPath);
	const transcript = opts.transcript;
	if (!transcript || !fs.existsSync(transcript)) {
		throw new Error(`transcript not found: ${transcript}`);
	}
	const s = await parseTranscript(transcript);
	const rawSession =
		opts.session || s.sessionId || path.basename(transcript, ".jsonl");
	const session = cleanName(rawSession);
	const project = projectName(opts.cwd || s.cwd);
	const created =
		s.first && !Number.isNaN(Date.parse(s.first))
			? dateOf(new Date(s.first))
			: dateOf();
	const name = `${created} ${session.slice(0, 8)}`;

	const configuredVault =
		opts.vaultDir !== undefined ? opts.vaultDir : vaultDir(cfg);
	let sessionsBase;
	let useDailyLink = false;

	if (opts.outDir) {
		sessionsBase = path.resolve(opts.outDir);
	} else if (configuredVault) {
		sessionsBase = path.join(configuredVault, "References", "sessions");
		useDailyLink = true;
	} else {
		sessionsBase = path.join(shadibrainHome(), "memory", "sessions");
	}

	const projectDir = path.join(sessionsBase, project);
	const file = path.join(projectDir, `${name}.md`);
	const rendered = redact(renderSessionNote(s, project, rawSession, created));
	atomicWrite(file, rendered);

	if (useDailyLink && configuredVault) {
		linkFromDaily(configuredVault, created, name);
	}

	const maxSessions =
		typeof opts.maxSessions === "number"
			? opts.maxSessions
			: cfg.memory && typeof cfg.memory.maxSessionNotes === "number"
				? cfg.memory.maxSessionNotes
				: DEFAULT_MAX_SESSIONS;
	const pruned = rotateProjectSessions(projectDir, maxSessions);

	return { file, project, session: rawSession, created, name, pruned };
}

async function main() {
	if (process.env.SHADIBRAIN_SESSION_CAPTURE === "0") return;
	const args = parseArgs(process.argv.slice(2));
	let hook = {};
	if (!args.transcript) {
		const raw = readStdinSync();
		if (raw && raw.trim()) {
			hook = JSON.parse(raw);
		}
	}
	const res = await captureSession({
		transcript: args.transcript || hook.transcript_path,
		cwd: args.cwd || hook.cwd,
		session: args.session || hook.session_id,
		outDir: args["out-dir"],
		maxSessions: args["max-sessions"]
			? Number(args["max-sessions"])
			: undefined,
	});
	process.stdout.write(`${res.file}\n`);
}

if (require.main === module) {
	main().catch((err) => {
		process.stderr.write(`shadibrain session-capture: ${err.message}\n`);
	});
}

module.exports = {
	commandHeads,
	parseTranscript,
	formatDuration,
	renderSessionNote,
	linkFromDaily,
	rotateProjectSessions,
	captureSession,
};
