const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const { rotateProjectSessions } = require("../src/core/session-capture");
const { buildHooksForProfile } = require("../src/core/init");
const { PROFILES, deepMerge } = require("../src/core/config");

const SCRIPT = path.resolve(
	__dirname,
	"..",
	"src",
	"core",
	"session-capture.js",
);
const SESSION = "abcd1234-0000-4000-8000-000000000001";
const T0 = "2026-03-05T10:00:00.000Z";
const T1 = "2026-03-05T11:05:00.000Z";
const DAY = (() => {
	const d = new Date(T0);
	const p = (n) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
})();
const NOTE = `${DAY} abcd1234`;

function mkEnv() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-capture-"));
	const vault = path.join(dir, "vault");
	const repo = path.join(dir, "myproj");
	const sbHome = path.join(dir, "sb-home");
	fs.mkdirSync(path.join(vault, "Templates"), { recursive: true });
	fs.writeFileSync(
		path.join(vault, "Templates", "Daily Note Template.md"),
		"---\ntags:\n  - daily\n---\n## Notes\n\n![[Daily.base]]",
	);
	fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
	fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
	return {
		dir,
		vault,
		repo,
		sbHome,
		transcript: path.join(dir, `${SESSION}.jsonl`),
		cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
	};
}

const user = (content, extra = {}, ts = T0) =>
	JSON.stringify({
		type: "user",
		message: { role: "user", content },
		timestamp: ts,
		sessionId: SESSION,
		...extra,
	});
const assistant = (blocks, ts = T0) =>
	JSON.stringify({
		type: "assistant",
		message: { role: "assistant", content: blocks },
		timestamp: ts,
		sessionId: SESSION,
	});
const toolUse = (
	name,
	input,
	id = `tu_${Math.random().toString(36).slice(2)}`,
) => ({
	type: "tool_use",
	id,
	name,
	input,
});
const writeTranscript = (env, lines) =>
	fs.writeFileSync(env.transcript, `${lines.join("\n")}\n`);

function runCapture(env, hook = {}, extraEnv = {}) {
	const r = spawnSync(process.execPath, [SCRIPT], {
		env: {
			...process.env,
			SHADIBRAIN_HOME: env.sbHome,
			SHADIBRAIN_VAULT: env.vault,
			...extraEnv,
		},
		input: JSON.stringify({
			session_id: SESSION,
			transcript_path: env.transcript,
			cwd: path.join(env.repo, "sub"),
			...hook,
		}),
		encoding: "utf8",
	});
	return { code: r.status, out: r.stdout, err: r.stderr };
}

const notePath = (env) =>
	path.join(env.vault, "References", "sessions", "myproj", `${NOTE}.md`);
const readNote = (env) => fs.readFileSync(notePath(env), "utf8");
const section = (text, h) =>
	(text.split(`## ${h}\n`)[1] || "").split("\n## ")[0];

test("writes structured markdown note with frontmatter and five sections under git-root project", () => {
	const env = mkEnv();
	try {
		writeTranscript(env, [
			user("hello there", {}, T0),
			assistant([toolUse("Bash", { command: "ls" })], T1),
		]);
		assert.equal(runCapture(env).code, 0);
		const text = readNote(env);
		assert.match(
			text,
			new RegExp(
				`^---\\ncategories:\\n {2}- "\\[\\[ShadiBrain\\]\\]"\\nproject: myproj\\nsession: ${SESSION}\\ncreated: ${DAY}\\nduration: 1h 5m\\n---`,
			),
		);
		for (const h of [
			"User prompts",
			"Task ids",
			"Files written or edited",
			"Command heads",
			"Skills used",
		]) {
			assert.ok(text.includes(`## ${h}\n`), `missing ${h}`);
		}
	} finally {
		env.cleanup();
	}
});

test("truncates prompts to 300 chars and skips meta, notification, and tool-result turns", () => {
	const env = mkEnv();
	try {
		writeTranscript(env, [
			user("first real prompt"),
			user("x".repeat(500)),
			user("<system-reminder>injected</system-reminder>"),
			user("<task-notification>\n<task-id>a1</task-id>\n</task-notification>"),
			user("meta text", { isMeta: true }),
			user([
				{ type: "tool_result", tool_use_id: "z", content: "tool output text" },
			]),
			user([{ type: "text", text: "block prompt" }]),
		]);
		runCapture(env);
		const prompts = section(readNote(env), "User prompts");
		assert.match(prompts, /1\. first real prompt/);
		assert.match(prompts, /2\. x{300}\.\.\./);
		assert.ok(!prompts.includes("x".repeat(301)));
		assert.match(prompts, /3\. block prompt/);
		for (const bad of [
			"injected",
			"task-id",
			"meta text",
			"tool output text",
		]) {
			assert.ok(!prompts.includes(bad), bad);
		}
	} finally {
		env.cleanup();
	}
});

test("extracts task ids from Agent calls and outcomes from tool results or notifications", () => {
	const env = mkEnv();
	try {
		writeTranscript(env, [
			assistant([
				toolUse(
					"Agent",
					{ description: "T7: build the thing", prompt: "long brief" },
					"tu_a",
				),
				toolUse("Agent", { description: "T8: check it", prompt: "x" }, "tu_b"),
				toolUse("Agent", { description: "no id here", prompt: "x" }, "tu_c"),
			]),
			user([
				{
					type: "tool_result",
					tool_use_id: "tu_a",
					content: [
						{ type: "text", text: "Outcome: done, all green\nWhat changed: x" },
					],
				},
			]),
			user(
				"<task-notification>\n<tool-use-id>tu_b</tool-use-id>\n<result>Outcome: partial\nrest</result>\n</task-notification>",
			),
		]);
		runCapture(env);
		const tasks = section(readNote(env), "Task ids");
		assert.match(
			tasks,
			/- T7: build the thing\n {2}- outcome: done, all green/,
		);
		assert.match(tasks, /- T8: check it\n {2}- outcome: partial/);
		assert.ok(!tasks.includes("no id here"));
		assert.ok(!tasks.includes("long brief"));
	} finally {
		env.cleanup();
	}
});

test("records file paths only, command heads without arguments, and skill counts", () => {
	const env = mkEnv();
	try {
		writeTranscript(env, [
			assistant([
				toolUse("Write", {
					file_path: "C:\\proj\\a.js",
					content: "SECRETBODY",
				}),
				toolUse("Edit", {
					file_path: "C:\\proj\\b.js",
					old_string: "OLDTEXT",
					new_string: "NEWTEXT",
				}),
				toolUse("Edit", {
					file_path: "C:\\proj\\b.js",
					old_string: "o",
					new_string: "n",
				}),
				toolUse("Bash", {
					command: "cd /x && git push --force origin hidden-branch",
				}),
				toolUse("Bash", {
					command:
						"API_URL=http://h rtk npm test -- --grep topsecretarg | tail -5",
				}),
				toolUse("Bash", {
					command:
						'python -c "import os; leakedhead(); x = 1" && for f in a; do echo $f; done',
				}),
				toolUse("Bash", { command: 'node -e "unclosedquote(); more' }),
				toolUse("Skill", { skill: "shadibrain:tdd" }),
			]),
		]);
		runCapture(env);
		const text = readNote(env);
		const files = section(text, "Files written or edited");
		assert.match(files, /- C:\\proj\\a\.js\n- C:\\proj\\b\.js\n/);
		assert.equal((files.match(/b\.js/g) || []).length, 1);
		assert.match(
			section(text, "Command heads"),
			/- git \(1\)\n- npm \(1\)\n- tail \(1\)\n- python \(1\)\n- echo \(1\)\n- node \(1\)\n/,
		);
		for (const noise of [
			"leakedhead",
			"unclosedquote",
			"- for",
			"- do",
			"- cd",
		]) {
			assert.ok(!section(text, "Command heads").includes(noise), noise);
		}
		assert.match(section(text, "Skills used"), /- shadibrain:tdd \(1\)/);
		for (const leak of [
			"SECRETBODY",
			"OLDTEXT",
			"hidden-branch",
			"topsecretarg",
			"API_URL",
			"--force",
		]) {
			assert.ok(!text.includes(leak), `leaked ${leak}`);
		}
	} finally {
		env.cleanup();
	}
});

test("daily note link is idempotent and preserves user edits across reruns", () => {
	const env = mkEnv();
	try {
		writeTranscript(env, [user("one")]);
		runCapture(env);
		const daily = path.join(env.vault, "Daily", `${DAY}.md`);
		const first = fs.readFileSync(daily, "utf8");
		assert.ok(first.includes(`- [[${NOTE}]]`));
		fs.appendFileSync(daily, "my own line\n");
		fs.appendFileSync(env.transcript, `${user("two later")}\n`);
		runCapture(env);

		const again = fs.readFileSync(daily, "utf8");
		assert.equal(again.split(`[[${NOTE}]]`).length - 1, 1);
		assert.ok(again.includes("my own line"));
		const dir = path.dirname(notePath(env));
		assert.deepEqual(fs.readdirSync(dir), [`${NOTE}.md`]);
		assert.match(
			section(readNote(env), "User prompts"),
			/1\. one\n2\. two later/,
		);
	} finally {
		env.cleanup();
	}
});

test("redacts API keys, tokens, JWTs, private keys, and passwords before writing", () => {
	const env = mkEnv();
	try {
		const synth = {
			sk: ["sk", "-", "a1B2".repeat(8)].join(""),
			ghp: ["ghp", "_", "Z9y8".repeat(6)].join(""),
			jwt: [
				"eyJ",
				"h".repeat(12),
				".eyJ",
				"p".repeat(12),
				".",
				"s".repeat(14),
			].join(""),
			pw: "hunter2hunter2",
			tok: "tokvalue987654",
			bearer: ["Bearer ", "Q".repeat(30)].join(""),
		};
		const pemHeader = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");
		const pemFooter = ["-----END ", "RSA PRIVATE KEY-----"].join("");
		writeTranscript(env, [
			user(
				`use ${synth.sk} and ${synth.ghp} and ${synth.jwt} with password=${synth.pw} and token: ${synth.tok}`,
			),
			user(
				`header ${synth.bearer}\n${pemHeader}\nMIIBOgIBAAJBAK\n${pemFooter}`,
			),
			assistant([toolUse("Write", { file_path: `C:\\keys\\${synth.sk}.txt` })]),
		]);
		runCapture(env);
		const text = readNote(env);
		for (const [k, v] of Object.entries(synth)) {
			assert.ok(!text.includes(v.replace("Bearer ", "")), `${k} leaked`);
		}
		assert.ok(!text.includes("MIIBOgIBAAJBAK"), "private key body leaked");
		assert.match(text, /\[REDACTED\]/);
		assert.match(text, /password=\[REDACTED\]/);
	} finally {
		env.cleanup();
	}
});

test("standalone mode writes under SHADIBRAIN_HOME and rotates old session notes", () => {
	const env = mkEnv();
	try {
		writeTranscript(env, [user("standalone summary")]);
		const r = runCapture(env, {}, { SHADIBRAIN_VAULT: "" });
		assert.equal(r.code, 0, r.err);
		const expected = path.join(
			env.sbHome,
			"memory",
			"sessions",
			"myproj",
			`${NOTE}.md`,
		);
		assert.ok(fs.existsSync(expected), `expected ${expected}`);

		const rotDir = path.join(env.dir, "rot");
		fs.mkdirSync(rotDir, { recursive: true });
		for (let i = 1; i <= 5; i++) {
			const f = path.join(rotDir, `2026-03-0${i} sess000${i}.md`);
			fs.writeFileSync(f, `note ${i}`);
			const t = new Date(`2026-03-0${i}T12:00:00Z`);
			fs.utimesSync(f, t, t);
		}
		const pruned = rotateProjectSessions(rotDir, 3);
		assert.equal(pruned.length, 2);
		assert.equal(fs.readdirSync(rotDir).length, 3);
	} finally {
		env.cleanup();
	}
});

test("fails open on missing transcript, garbage lines, malformed stdin, and honors kill switch", () => {
	const env = mkEnv();
	try {
		const missing = runCapture(env, {
			transcript_path: path.join(env.dir, "nope.jsonl"),
		});
		assert.equal(missing.code, 0);
		assert.match(missing.err, /transcript not found/);

		writeTranscript(env, ["not json {", user("survives garbage")]);
		assert.equal(runCapture(env).code, 0);
		assert.match(readNote(env), /survives garbage/);

		const bad = spawnSync(process.execPath, [SCRIPT], {
			input: "not json",
			encoding: "utf8",
			env: {
				...process.env,
				SHADIBRAIN_HOME: env.sbHome,
				SHADIBRAIN_VAULT: env.vault,
			},
		});
		assert.equal(bad.status, 0);

		const envOff = mkEnv();
		try {
			writeTranscript(envOff, [user("should not capture")]);
			const off = runCapture(envOff, {}, { SHADIBRAIN_SESSION_CAPTURE: "0" });
			assert.equal(off.code, 0);
			assert.equal(fs.existsSync(notePath(envOff)), false);
		} finally {
			envOff.cleanup();
		}
	} finally {
		env.cleanup();
	}
});

test("init wires SessionEnd and PreCompact only when sessionCapture or obsidianVault is opted in", () => {
	const defaultHooks = buildHooksForProfile(PROFILES.standard);
	assert.equal(defaultHooks.SessionEnd, undefined);
	assert.equal(defaultHooks.PreCompact, undefined);

	const optInCfg = deepMerge(PROFILES.standard, {
		memory: { sessionCapture: true },
	});
	const optInHooks = buildHooksForProfile(optInCfg);
	assert.ok(Array.isArray(optInHooks.SessionEnd));
	assert.ok(Array.isArray(optInHooks.PreCompact));
	assert.ok(
		JSON.stringify(optInHooks.SessionEnd).includes("session-capture.js"),
	);
});
