#!/usr/bin/env node

// shadibrain PreToolUse Bash/PowerShell Firewall.
// Full shell-word lexer (quotes, escapes, ; && || | & newline, $( ), backticks, heredocs,
// ANSI-C $'...', wrapper unwrapping for sudo/env -S/npx/xargs/docker exec/kubectl exec,
// and recursive sh -c / bash -c / pwsh -Command / cmd /c / eval inspection).
//
// Deny rules (hard block):
//   - recursive delete on filesystem root, drive root, user home, parent (..), or cwd wildcard (*)
//   - git push with --force, -f (including flag clusters like -fu), +refspec, or --mirror
//   - nesting deeper than MAX_DEPTH (8)
// Ask rules (interactive confirmation for 26 destructive command families):
//   - git reset --hard / checkout . / restore . / clean -f / branch -D / filter-branch / stash drop
//   - SQL DROP/TRUNCATE/DELETE-without-WHERE, docker rm -f / system prune, kubectl delete,
//     terraform destroy, prisma migrate reset, redis FLUSHALL/FLUSHDB, find -delete,
//     rsync --delete, chmod -R 777/o+w, dd to /dev/*, mkfs, shred, dropdb, non-root recursive delete.
//
// Allowed without friction: --force-with-lease, --force-if-includes, commit messages/echo mentioning flags.
// Fails open on malformed input (logs to stderr, exits 0). Off switch: SHADIBRAIN_BASH_GUARD=0.

const os = require("os");
const { loadConfig } = require("../core/config");

const STDIN_TIMEOUT_MS = 1500;
const MAX_DEPTH = 8;
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash"]);
const PS_SHELLS = new Set(["powershell", "pwsh"]);
const REMOVERS = new Set([
	"rm",
	"rmdir",
	"rd",
	"del",
	"erase",
	"ri",
	"remove-item",
]);
const CMD_REMOVERS = new Set(["rd", "rmdir", "del", "erase"]);
const WRAPPERS = new Set([
	"sudo",
	"doas",
	"command",
	"builtin",
	"exec",
	"nohup",
	"time",
	"nice",
	"env",
	"timeout",
	"stdbuf",
	"setsid",
	"ionice",
	"watch",
	"busybox",
	"xargs",
	"runuser",
	"npx",
	"pnpx",
	"bunx",
]);
const PKG_RUNNERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const PKG_BINS = new Set(["pnpm", "yarn", "bun"]);
const EXEC_HOSTS = new Set(["docker", "docker-compose", "kubectl"]);
const RUNNER_SUBS = new Set(["exec", "dlx", "x"]);
const SU_SHELLS = new Set(["su", "runuser"]);
const SUDO_LONG = [
	"--user",
	"--group",
	"--host",
	"--prompt",
	"--chdir",
	"--chroot",
	"--role",
	"--type",
	"--other-user",
	"--close-from",
	"--command-timeout",
];
const WRAPPER_OPT_ARG = {
	sudo: ["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", ...SUDO_LONG],
	nice: ["-n"],
	timeout: ["-s", "-k"],
	env: ["-u", "-C"],
	exec: ["-a"],
	ionice: ["-c", "-n"],
	doas: ["-u", "-C"],
	stdbuf: ["-i", "-o", "-e", "--input", "--output", "--error"],
	watch: ["-n", "--interval"],
	runuser: ["-u", "-g", "-G", "--user", "--group", "--supp-group"],
	npx: ["-p", "--package"],
	xargs: [
		"-I",
		"-n",
		"-P",
		"-L",
		"-s",
		"-d",
		"-E",
		"-a",
		"--max-args",
		"--max-lines",
		"--max-procs",
		"--max-chars",
		"--delimiter",
		"--arg-file",
	],
};
const ENV_SPLIT_RE = /^(?:-[i0v]*S|--split-string=?)(.*)$/s;
const NPX_CALL_RE = /^(?:-c|--call)(?:=(.*))?$/s;
const KNOWN_NAMES = new Set([
	"git",
	"cmd",
	"eval",
	...SU_SHELLS,
	...SHELLS,
	...PS_SHELLS,
	...REMOVERS,
	...WRAPPERS,
]);
const RESERVED = new Set([
	"if",
	"then",
	"else",
	"elif",
	"while",
	"until",
	"do",
	"!",
	"{",
	"time",
]);
const ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const GIT_OPTS_WITH_VALUE = new Set([
	"-c",
	"-C",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--config-env",
	"--super-prefix",
	"--attr-source",
]);
const HOME_VAR_RE =
	/^(?:~[A-Za-z_][\w.-]*|~|\$(?:HOME|USERPROFILE|\{(?:HOME|USERPROFILE)(?:[^\w}][^}]*)?\})|%(?:USERPROFILE|HOME)%|\$\{?env:(?:USERPROFILE|HOME)\}?)(?=[/\\]|$)/i;

class TooDeep extends Error {}

// ---------------------------------------------------------------- shell-word lexer
const endWord = (x) => {
	if (x.has && !x.skip) x.words.push(x.cur);
	if (x.has) x.skip = false;
	x.cur = "";
	x.has = false;
};
const endCmd = (x) => {
	endWord(x);
	if (x.words.length) x.cmds.push(x.words);
	x.words = [];
	x.skip = false;
};

function readSub(s, i, x, depth, lit) {
	const r = scan(s, i, depth + 1, true, lit);
	x.cmds.push(...r.cmds);
	x.cur += "$()";
	x.has = true;
	return r.end;
}

function readBacktick(s, i, x, depth) {
	const e = s.indexOf("`", i);
	const end = e < 0 ? s.length : e;
	x.cmds.push(...scan(s.slice(i, end), 0, depth + 1, false).cmds);
	x.cur += "$()";
	x.has = true;
	return end + 1;
}

function readPsEscape(s, i, x) {
	const n = s[i + 1];
	if (n === "\n") return i + 2;
	if (n === "\r" && s[i + 2] === "\n") return i + 3;
	if (n !== undefined) {
		x.cur += n;
		x.has = true;
		return i + 2;
	}
	return i + 1;
}

function readDouble(s, i, x, depth, lit) {
	x.has = true;
	while (i < s.length) {
		const c = s[i];
		if (c === '"') return i + 1;
		if (lit && c === "`") i = readPsEscape(s, i, x);
		else if (
			!lit &&
			c === "\\" &&
			i + 1 < s.length &&
			'"\\$`\n'.includes(s[i + 1])
		) {
			if (s[i + 1] !== "\n") x.cur += s[i + 1];
			i += 2;
		} else if (c === "$" && s[i + 1] === "(")
			i = readSub(s, i + 2, x, depth, lit);
		else if (c === "`" && !lit) i = readBacktick(s, i + 1, x, depth);
		else {
			x.cur += c;
			i++;
		}
	}
	return i;
}

const ANSI_SIMPLE = {
	n: "\n",
	t: "\t",
	r: "\r",
	a: "\x07",
	b: "\b",
	e: "\x1b",
	E: "\x1b",
	f: "\f",
	v: "\v",
	"\\": "\\",
	"'": "'",
	'"': '"',
	"?": "?",
};
const ANSI_NUM_RE =
	/^(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3}))/;
function readAnsiC(s, i, x) {
	x.has = true;
	while (i < s.length && s[i] !== "'") {
		if (s[i] !== "\\" || i + 1 >= s.length) {
			x.cur += s[i++];
			continue;
		}
		const m = ANSI_NUM_RE.exec(s.slice(i + 1, i + 11));
		if (m) {
			const cp = parseInt(
				m[1] ?? m[2] ?? m[3] ?? m[4],
				m[4] === undefined ? 16 : 8,
			);
			x.cur += cp > 0x10ffff ? "" : String.fromCodePoint(cp);
			i += 1 + m[0].length;
		} else if (Object.hasOwn(ANSI_SIMPLE, s[i + 1])) {
			x.cur += ANSI_SIMPLE[s[i + 1]];
			i += 2;
		} else {
			x.cur += "\\" + s[i + 1];
			i += 2;
		}
	}
	return i + 1;
}

function readEscape(s, i, x) {
	const n = s[i + 1];
	if (n === "\n") return i + 2;
	if (n !== undefined && /[\s"'$`\\;&|()<>*?#~!]/.test(n)) {
		x.cur += n;
		x.has = true;
		return i + 2;
	}
	x.cur += "\\";
	x.has = true;
	return i + 1;
}

function skipHeredocBodies(s, i, docs) {
	for (const d of docs.splice(0)) {
		while (i < s.length) {
			let e = s.indexOf("\n", i);
			if (e < 0) e = s.length;
			const line = s.slice(i, e).replace(/\r$/, "");
			i = e + 1;
			if ((d.strip ? line.replace(/^\t+/, "") : line) === d.word) break;
		}
	}
	return i;
}

function readHeredocOp(s, i, x, docs) {
	const re = /<<(-?)[ \t]*(?:'([^']*)'|"([^"]*)"|\\?([^\s;&|()<>'"]+))/y;
	re.lastIndex = i;
	const m = re.exec(s);
	if (m) {
		docs.push({ word: m[2] ?? m[3] ?? m[4], strip: m[1] === "-" });
		return re.lastIndex;
	}
	x.cur += "<<";
	x.has = true;
	return i + 2;
}

const REDIRECT_RE = /&?(?:<<<|>>|[<>][&|>]?)/y;
function readRedirect(s, i, x) {
	if (/^\d+$/.test(x.cur)) {
		x.cur = "";
		x.has = false;
	}
	endWord(x);
	REDIRECT_RE.lastIndex = i;
	x.skip = REDIRECT_RE.test(s);
	return x.skip ? REDIRECT_RE.lastIndex : i + 1;
}

function scan(s, start, depth, inSub, lit = false) {
	if (depth > MAX_DEPTH)
		throw new TooDeep("command nesting is too deep to inspect");
	const x = { cmds: [], words: [], cur: "", has: false, skip: false };
	const docs = [];
	let i = start;
	while (i < s.length) {
		const c = s[i];
		if (c === "'") {
			const e = s.indexOf("'", i + 1);
			const end = e < 0 ? s.length : e;
			x.cur += s.slice(i + 1, end);
			x.has = true;
			i = end + 1;
		} else if (c === '"') i = readDouble(s, i + 1, x, depth, lit);
		else if (c === "\\" && !lit) i = readEscape(s, i, x);
		else if (c === "`" && lit) i = readPsEscape(s, i, x);
		else if (c === "$" && s[i + 1] === "(")
			i = readSub(s, i + 2, x, depth, lit);
		else if (c === "$" && s[i + 1] === "'" && !lit) i = readAnsiC(s, i + 2, x);
		else if (c === "$" && s[i + 1] === '"' && !lit) i++;
		else if (c === "`") i = readBacktick(s, i + 1, x, depth);
		else if (c === "#" && !x.has) {
			const e = s.indexOf("\n", i);
			i = e < 0 ? s.length : e;
		} else if (c === "<" && s[i + 1] === "<" && s[i + 2] !== "<" && !lit)
			i = readHeredocOp(s, i, x, docs);
		else if (c === ")" && inSub) {
			endCmd(x);
			return { cmds: x.cmds, end: i + 1 };
		} else if (c === "\n") {
			endCmd(x);
			i++;
			if (docs.length) i = skipHeredocBodies(s, i, docs);
		} else if (c === " " || c === "\t" || c === "\r") {
			endWord(x);
			i++;
		} else if (
			c === "<" ||
			c === ">" ||
			(c === "&" && s[i + 1] === ">" && s[i - 1] !== "&")
		)
			i = readRedirect(s, i, x);
		else if (";&|()".includes(c)) {
			endCmd(x);
			i++;
		} else {
			x.cur += c;
			x.has = true;
			i++;
		}
	}
	endCmd(x);
	return { cmds: x.cmds, end: i };
}

// ---------------------------------------------------------------- path normalization
function canon(p) {
	p = p
		.replace(/\\/g, "/")
		.replace(/\/{2,}/g, "/")
		.toLowerCase();
	p = p
		.replace(/^\/(?:mnt|cygdrive)\/(?=[a-z](?:\/|$))/, "/")
		.replace(/^([a-z]):(?=\/|$)/, "/$1");
	const abs = p.startsWith("/");
	const segs = [];
	for (const seg of p.split("/")) {
		if (seg === "" || seg === ".") continue;
		if (seg !== "..") segs.push(seg);
		else if (segs.length && segs[segs.length - 1] !== "..") segs.pop();
		else if (!abs) segs.push("..");
	}
	return { abs, segs };
}

function dangerousTarget(raw, home) {
	const { abs, segs } = canon(
		raw.replace(HOME_VAR_RE, (m) =>
			/^~[A-Za-z_]/.test(m) ? `/home/${m.slice(1)}` : home,
		),
	);
	const glob = segs.length > 0 && /^(?:\*+|\.\*)$/.test(segs[segs.length - 1]);
	if (glob) segs.pop();
	if (!abs) {
		if (segs.length && segs.every((s) => s === ".."))
			return "the parent directory";
		return glob && !segs.length ? "all files in the current directory" : null;
	}
	const rest = /^[a-z]$/.test(segs[0] || "") ? segs.slice(1) : segs;
	if (!segs.length) return "the filesystem root";
	if (segs.length === 1 && !rest.length) return "a drive root";
	if ((rest[0] === "users" || rest[0] === "home") && rest.length <= 2)
		return "a user home";
	if (rest.length === 1 && rest[0] === "root") return "a user home";
	return segs.join("/") === canon(home).segs.join("/") ? "a user home" : null;
}

// ---------------------------------------------------------------- command checks
const baseName = (w) =>
	String(w || "")
		.replace(/\\/g, "/")
		.split("/")
		.pop()
		.toLowerCase()
		.replace(/\.(?:exe|cmd|bat)$/, "");

function cmdName(word, lit) {
	const a = baseName(word);
	if (lit || !String(word).includes("\\")) return a;
	const b = baseName(String(word).replace(/\\/g, ""));
	return !KNOWN_NAMES.has(a) && KNOWN_NAMES.has(b) ? b : a;
}

const unescapeFlag = (a) => (/^\\*[-+]/.test(a) ? a.replace(/\\/g, "") : a);
const splitWords = (str) => scan(str, 0, 0, false).cmds.flat();
const takesValue = (withValue, a) =>
	withValue.includes(a) ||
	(/^-[A-Za-z]{2,}$/.test(a) && withValue.includes(`-${a.slice(-1)}`));

function suScript(args) {
	const eq = args.find((a) => a.startsWith("--command="));
	if (eq) return eq.slice("--command=".length);
	const at = args.findIndex(
		(a) => /^-[A-Za-z]*c$/.test(a) || a === "--command",
	);
	return at < 0 || at + 1 >= args.length ? null : args[at + 1];
}

function unwrap(words, lit) {
	const w = words.slice();
	for (;;) {
		while (w.length && (ASSIGN_RE.test(w[0]) || RESERVED.has(w[0]))) w.shift();
		let name = cmdName(w[0], lit);
		if (PKG_RUNNERS.has(name) && RUNNER_SUBS.has(w[1])) {
			w.splice(1, 1);
			name = "npx";
		}
		if (
			!WRAPPERS.has(name) ||
			(name === "runuser" && suScript(w.slice(1)) !== null)
		)
			return w;
		w.shift();
		const withValue = WRAPPER_OPT_ARG[name] || [];
		let positional = name === "timeout" ? 1 : 0;
		while (w.length) {
			const split = name === "env" ? ENV_SPLIT_RE.exec(w[0]) : null;
			const call = name === "npx" ? NPX_CALL_RE.exec(w[0]) : null;
			if (call) return ["sh", "-c", call[1] ?? w[1] ?? ""];
			if (split)
				w.splice(0, split[1] ? 1 : 2, ...splitWords(split[1] || w[1] || ""));
			else if (takesValue(withValue, w[0])) w.splice(0, 2);
			else if (w[0].startsWith("-") || ASSIGN_RE.test(w[0])) w.shift();
			else if (positional-- > 0) w.shift();
			else break;
		}
		if (name === "watch" && /\s/.test(w[0] || ""))
			w.splice(0, w.length, ...splitWords(w.join(" ")));
	}
}

const CMD_SWITCHES_RE = /^(?:\/[a-z])+$/i;
const isRecursive = (a, name) =>
	/^-[A-Za-z]*[rR]/.test(a) ||
	/^--rec/i.test(a) ||
	/^\/s$/i.test(a) ||
	(CMD_REMOVERS.has(name) && CMD_SWITCHES_RE.test(a) && /\/s/i.test(a));

function checkRemove(name, args, ctx) {
	if (!args.some((a) => isRecursive(a, name))) return null;
	let literal = false;
	for (const a of args) {
		const named = /^-(?:literal)?path:(.+)$/i.exec(a);
		let targets;
		if (literal) targets = [a];
		else if (a === "--") {
			literal = true;
			continue;
		} else if (named) targets = [named[1]];
		else if (
			a.startsWith("-") ||
			(CMD_REMOVERS.has(name) && CMD_SWITCHES_RE.test(a))
		)
			continue;
		else targets = [a];
		for (const t of targets.flatMap((v) => v.split(",")).filter(Boolean)) {
			const label = dangerousTarget(t, ctx.home);
			if (label) return `recursive delete of ${label} (${t})`;
		}
	}
	return null;
}

function forceArg(rest) {
	for (let j = 0; j < rest.length; j++) {
		const a = rest[j];
		if (a === "--push-option") {
			j++;
			continue;
		}
		if (a === "--force" || a === "--mirror" || a.startsWith("+")) return a;
		if (!/^-[A-Za-z]/.test(a)) continue;
		for (let k = 1; k < a.length; k++) {
			if (a[k] === "f") return a;
			if (a[k] === "o") {
				if (k === a.length - 1) j++;
				break;
			}
		}
	}
	return null;
}

function checkGit(args) {
	let i = 0;
	while (i < args.length && args[i].startsWith("-"))
		i += GIT_OPTS_WITH_VALUE.has(args[i]) ? 2 : 1;
	if (args[i] !== "push") return null;
	const force = forceArg(args.slice(i + 1));
	return force ? `force push (${force}). Use --force-with-lease` : null;
}

// ---------------------------------------------------------------- ask rules (26 families)
const SQL_CLIENTS = [
	"psql",
	"pgcli",
	"mysql",
	"mycli",
	"mariadb",
	"sqlite3",
	"sqlcmd",
	"invoke-sqlcmd",
	"sqlplus",
	"duckdb",
	"usql",
	"clickhouse-client",
];
const SQL_RISKS = [
	[/\bdrop\s+(?:database|schema)\b/i, "DROP DATABASE"],
	[/\bdrop\s+table\b/i, "DROP TABLE"],
	[/\btruncate\s+(?:table\s+)?\w/i, "TRUNCATE"],
];
const DOCKER_OPTS = new Set([
	"-H",
	"--host",
	"-c",
	"--context",
	"--config",
	"-l",
	"--log-level",
]);
const KUBECTL_OPTS = new Set([
	"-n",
	"--namespace",
	"--context",
	"--cluster",
	"--user",
	"--kubeconfig",
	"-s",
	"--server",
	"--as",
	"--token",
]);
const ASK_OPT_VALUE = {
	git: GIT_OPTS_WITH_VALUE,
	docker: DOCKER_OPTS,
	kubectl: KUBECTL_OPTS,
};
const flag = (a, sf, long, shorts) =>
	a.includes(long) || [...shorts].some((c) => sf.includes(c));
const CMD_RECURSIVE_RE = /^(?:\/[a-z])*\/s(?:\/[a-z])*$/i;

function askSql(p, a) {
	const sql = a.join(" ");
	const risk = SQL_RISKS.find(([re]) => re.test(sql));
	if (risk) return `SQL ${risk[1]}`;
	return (
		sql
			.split(";")
			.some((s) => /\bdelete\s+from\b/i.test(s) && !/\bwhere\b/i.test(s)) &&
		"SQL DELETE FROM without WHERE"
	);
}

function askGit(p, a, sf) {
	switch (p[0]) {
		case "reset":
			return (
				a.includes("--hard") && "git reset --hard (drops uncommitted work)"
			);
		case "checkout":
			return p.includes(".") && "git checkout . (drops uncommitted work)";
		case "restore":
			return (
				p.includes(".") &&
				(!flag(a, sf, "--staged", "S") || flag(a, sf, "--worktree", "W")) &&
				"git restore . (drops uncommitted work)"
			);
		case "clean":
			return (
				flag(a, sf, "--force", "f") &&
				!flag(a, sf, "--dry-run", "n") &&
				"git clean -f (deletes untracked files)"
			);
		case "branch":
			return (
				flag(a, sf, "--delete", "dD") &&
				flag(a, sf, "--force", "Df") &&
				"git branch -D (force-deletes a branch)"
			);
		case "filter-branch":
			return "git filter-branch (rewrites history)";
		case "stash":
			return p[1] === "drop" && "git stash drop (loses the stash)";
		default:
			return null;
	}
}

function askDocker(p, a, sf) {
	if (p[0] === "system" && p[1] === "prune")
		return "docker system prune (removes unused data)";
	return (
		(p[0] === "rm" || (p[0] === "container" && p[1] === "rm")) &&
		flag(a, sf, "--force", "f") &&
		"docker rm -f (kills running containers)"
	);
}

const psRecurse = (x) => {
	const m = /^(-r[a-z]*)(?::(.*))?$/i.exec(x);
	return (
		Boolean(m) &&
		"-recurse".startsWith(m[1].toLowerCase()) &&
		!/^\$?(?:false|0)$/i.test(m[2] ?? "")
	);
};

const askRecursive = (name, x, lit) => {
	if (name !== "rm")
		return psRecurse(x) || (CMD_REMOVERS.has(name) && CMD_RECURSIVE_RE.test(x));
	return lit
		? psRecurse(x) || /^-[fivdI]*[rR][rRfivdI]*$/.test(x) || /^--rec/.test(x)
		: /^-[A-Za-z]*[rR]/.test(x) || /^--rec/.test(x);
};

const SYMBOLIC_MODE_RE = /^([ugoa]*)([+=])([rwxXst]*)$/;
const othersWrite = (mode) =>
	/^[0-7]?777$/.test(mode) ||
	mode.split(",").some((c) => {
		const m = SYMBOLIC_MODE_RE.exec(c);
		return (
			m &&
			(m[1]
				? /[ao]/.test(m[1]) && m[3].includes("w")
				: /^(?=.*r)(?=.*w)(?=.*x)/.test(m[3]))
		);
	});

function firstWord(args, withValue, from = 0) {
	for (let i = from; i < args.length; i++) {
		if (takesValue(withValue, args[i])) i++;
		else if (!args[i].startsWith("-")) return i;
	}
	return -1;
}

const COMPOSE_OPTS = [
	"-f",
	"--file",
	"-p",
	"--project-name",
	"--profile",
	"--env-file",
	"--project-directory",
	"--ansi",
	"--parallel",
	"--progress",
];
const EXEC_OPTS = [
	"-e",
	"--env",
	"-u",
	"--user",
	"-w",
	"--workdir",
	"--env-file",
	"--detach-keys",
	"--index",
];

function execInner(name, args) {
	if (name === "kubectl") {
		const k = firstWord(args, [...KUBECTL_OPTS]);
		const at = args[k] === "exec" ? args.indexOf("--", k) : -1;
		return at < 0 ? null : args.slice(at + 1);
	}
	let i = firstWord(args, name === "docker" ? [...DOCKER_OPTS] : COMPOSE_OPTS);
	if (name === "docker" && args[i] === "compose")
		i = firstWord(args, COMPOSE_OPTS, i + 1);
	else if (name === "docker" && args[i] === "container")
		i = firstWord(args, [], i + 1);
	const c = args[i] === "exec" ? firstWord(args, EXEC_OPTS, i + 1) : -1;
	return c < 0 ? null : args.slice(c + 1);
}

const ASK = {
	git: askGit,
	docker: askDocker,
	kubectl: (p, a) =>
		p[0] === "delete" &&
		!a.some((x) => x.startsWith("--dry-run")) &&
		"kubectl delete (removes cluster resources)",
	chmod: (p, a, sf) =>
		flag(a, sf, "--recursive", "R") &&
		a.some(othersWrite) &&
		"chmod -R 777 or o+w (opens permissions on a tree)",
	mkfs: () => "mkfs (formats a device)",
	dd: (p, a) =>
		a.some((x) => /^of=\/dev\/(?!null$|std(?:out|err)$)/.test(x)) &&
		"dd to a device (overwrites it)",
	find: (p, a) => a.includes("-delete") && "find -delete (deletes every match)",
	shred: () => "shred (destroys file contents)",
	rsync: (p, a, sf) =>
		a.some((x) => /^--del(?:ete.*)?$/.test(x)) &&
		!flag(a, sf, "--dry-run", "n") &&
		"rsync --delete (deletes in the destination)",
	terraform: (p, a) =>
		(p[0] === "destroy" ||
			(p[0] === "apply" &&
				a.some((x) => /^--?destroy(?:=(?:true|1))?$/i.test(x)))) &&
		"terraform destroy (destroys infrastructure)",
	prisma: (p) =>
		p[0] === "migrate" &&
		p[1] === "reset" &&
		"prisma migrate reset (drops the database)",
	"redis-cli": (p, a) =>
		a.some((x) => /^flush(?:all|db)$/i.test(x)) &&
		"redis FLUSHALL (empties the keyspace)",
	dropdb: () => "dropdb (drops a database)",
};
for (const c of SQL_CLIENTS) ASK[c] = askSql;
for (const r of REMOVERS)
	ASK[r] = (p, a, sf, name, lit) =>
		a.some((x) => askRecursive(name, x, lit)) && "recursive delete";

function checkAsk(name, args, lit) {
	const key = name.startsWith("mkfs.") ? "mkfs" : name;
	if (!Object.hasOwn(ASK, key)) return null;
	const withValue = ASK_OPT_VALUE[key] || new Set();
	const p = [];
	for (let i = 0; i < args.length; i++) {
		if (withValue.has(args[i])) i++;
		else if (!args[i].startsWith("-")) p.push(args[i]);
	}
	const sf = args
		.filter((x) => /^-[A-Za-z]+$/.test(x))
		.map((x) => x.slice(1))
		.join("");
	return ASK[key](p, args, sf, name, lit) || null;
}

function decodePsEncodedCommand(raw) {
	const cleaned = String(raw || "").replace(/\s+/g, "");
	if (!cleaned || !/^[A-Za-z0-9+/=]+$/.test(cleaned)) return null;
	try {
		const decoded = Buffer.from(cleaned, "base64").toString("utf16le");
		return decoded.replace(/\0/g, "").trim() || null;
	} catch {
		return null;
	}
}

function extractPsSubexpressions(script) {
	const out = [];
	const s = String(script || "");
	for (let i = 0; i < s.length - 1; i += 1) {
		if (s[i] === "$" && s[i + 1] === "(") {
			let depth = 1;
			let j = i + 2;
			while (j < s.length && depth > 0) {
				if (s[j] === "(") depth += 1;
				else if (s[j] === ")") depth -= 1;
				j += 1;
			}
			if (depth === 0) {
				const inner = s.slice(i + 2, j - 1).trim();
				if (inner) out.push(inner);
				i = j - 1;
			}
		}
	}
	return out;
}

function inlineScript(name, args) {
	let at = -1;
	if (SHELLS.has(name)) {
		at = args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a));
		if (at >= 0 && args[at + 1] === "--") at++;
	} else if (PS_SHELLS.has(name)) {
		const encAt = args.findIndex((a) =>
			/^-(?:e|ec|enc|encoded|encodedcommand)$/i.test(a),
		);
		if (encAt >= 0 && encAt + 1 < args.length) {
			return decodePsEncodedCommand(args[encAt + 1]);
		}
		at = args.findIndex((a) => /^-c(?:ommand)?$/i.test(a));
	} else if (name === "iex" || name === "invoke-expression") {
		return args.join(" ") || null;
	} else if (name === "cmd") at = args.findIndex((a) => /^\/[ck]$/i.test(a));
	else if (name === "eval") return args.join(" ");
	else if (SU_SHELLS.has(name)) return suScript(args);
	return at < 0 || at + 1 >= args.length ? null : args.slice(at + 1).join(" ");
}

function analyze(words, depth, ctx) {
	const w = unwrap(ctx.lit ? words : words.map(unescapeFlag), ctx.lit);
	if (!w.length) return null;
	let name = cmdName(w[0], ctx.lit);
	let args = w.slice(1);
	if (
		PKG_BINS.has(name) &&
		Object.hasOwn(ASK, args[0]) &&
		!REMOVERS.has(args[0])
	) {
		name = cmdName(args[0], ctx.lit);
		args = args.slice(1);
	}
	const deny =
		name === "git"
			? checkGit(args)
			: REMOVERS.has(name)
				? checkRemove(name, args, ctx)
				: null;
	if (deny) return deny;
	const ask = checkAsk(name, args, ctx.lit);
	if (ask) ctx.asks.push(ask);
	const inner = EXEC_HOSTS.has(name) ? execInner(name, args) : null;
	if (inner && inner.length) {
		const r = analyze(inner, depth, ctx);
		if (r) return r;
	}
	const script = inlineScript(name, args);
	return script === null
		? null
		: inspect(script, depth + 1, {
				...ctx,
				lit: PS_SHELLS.has(name) || name === "cmd",
			});
}

function inspect(command, depth, ctx) {
	if (depth > MAX_DEPTH)
		throw new TooDeep("command nesting is too deep to inspect");
	if (ctx.lit) {
		for (const sub of extractPsSubexpressions(command)) {
			const subReason = inspect(sub, depth + 1, ctx);
			if (subReason) return subReason;
		}
	}
	for (const words of scan(command, 0, depth, false, ctx.lit).cmds) {
		const reason = analyze(words, depth, ctx);
		if (reason) return reason;
	}
	return null;
}

function classify(command, opts = {}) {
	const ctx = {
		home: opts.home || os.homedir(),
		lit: Boolean(opts.powershell),
		asks: [],
	};
	try {
		const reason = inspect(String(command), 0, ctx);
		if (reason) return { decision: "deny", reason };
	} catch (e) {
		if (e instanceof TooDeep) return { decision: "deny", reason: e.message };
		throw e;
	}
	return ctx.asks.length ? { decision: "ask", reason: ctx.asks[0] } : null;
}

function check(command, opts = {}) {
	const v = classify(command, opts);
	return v && v.decision === "deny" ? v.reason : null;
}

function formatHookDecision(decision, reason, source = "bash-guard") {
	const norm = String(decision || "allow").toLowerCase();
	if (norm !== "deny" && norm !== "ask") {
		return {
			decision: "allow",
			source,
			reason: reason || "allowed",
			hookSpecificOutput: null,
		};
	}
	const tail =
		norm === "deny"
			? "Ask the user if this is intended."
			: "Approve only if this is intended.";
	const fullReason = `shadibrain ${source}: ${reason}. ${tail}`;
	return {
		decision: norm,
		source,
		reason,
		hookSpecificOutput: {
			hookEventName: "PreToolUse",
			permissionDecision: norm,
			permissionDecisionReason: fullReason,
		},
	};
}

function decide(data, opts) {
	if (!data || typeof data !== "object" || Array.isArray(data))
		throw new Error("hook input is not a JSON object");
	if (data.tool_name && !["Bash", "PowerShell"].includes(data.tool_name))
		return null;
	const command = (data.tool_input || {}).command;
	if (typeof command !== "string" || !command.trim()) return null;
	const v = classify(command, {
		...opts,
		powershell: data.tool_name === "PowerShell",
	});
	if (!v) return null;
	return {
		hookSpecificOutput: formatHookDecision(v.decision, v.reason, "bash-guard")
			.hookSpecificOutput,
	};
}

function readStdin(callback) {
	let raw = "";
	let done = false;
	const finish = () => {
		if (done) return;
		done = true;
		process.stdin.destroy();
		callback(raw);
	};
	process.stdin.on("data", (c) => {
		raw += c;
	});
	process.stdin.on("end", finish);
	process.stdin.on("error", finish);
	setTimeout(finish, STDIN_TIMEOUT_MS).unref();
}

function main() {
	readStdin((raw) => {
		try {
			const cfg = loadConfig();
			if (cfg.guards.bashGuard) {
				const out = decide(
					JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw),
					{},
				);
				if (out) process.stdout.write(JSON.stringify(out));
			}
		} catch (e) {
			process.stderr.write(
				`shadibrain bash-guard: ${e.message} (call allowed)\n`,
			);
		}
		process.exitCode = 0;
	});
}

module.exports = { check, classify, decide, formatHookDecision, scan };

if (require.main === module) main();
