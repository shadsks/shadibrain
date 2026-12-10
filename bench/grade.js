#!/usr/bin/env node

// shadibrain Blind Rule-Adherence Statistical Grader (zero external deps).
// Usage: node bench/grade.js <dir> [--seed N] [--reveal] [--cases path] [--json]
// <dir> holds two variant folders containing <caseId>.txt (or <caseId>__<run>.txt).
// Runs regex/count checks from cases.json, blind-labels variants X/Y with a seeded
// mulberry32 PRNG, and computes exact two-sided sign-test p-values on decisive pairs.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const SEED_LIMIT = 2 ** 32;
const LONG_WORDS = 25;
const MIN_DECISIVE = 10;
const ALPHA = 0.05;
const NEXT_RE = /^[\s*_>#-]*Next:/;

function rng(seed) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const words = (s) => s.split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w));

function sentences(text) {
	const plain = text
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/`[^`]*`/g, " code ");
	const out = [];
	for (const raw of plain.split(/\r?\n/)) {
		const line = raw.replace(/^\s*(?:[-*+>]|\d+[.)]|#+)\s+/, "").trim();
		if (!line || line.startsWith("|")) continue;
		for (const s of line.split(/(?<=[.!?])\s+/)) {
			const n = words(s).length;
			if (n) out.push(n);
		}
	}
	return out;
}

function checkList(def, c) {
	return [
		...def.defaults.map((check) => ({ key: check.id, check })),
		...c.checks.map((check) => ({ key: `${c.id}/${check.id}`, check })),
	];
}

function runCheck(check, text, sent) {
	switch (check.type) {
		case "present":
			return new RegExp(check.pattern, check.flags || "").test(text);
		case "absent":
			return !new RegExp(check.pattern, check.flags || "").test(text);
		case "next": {
			const lines = text.split(/\r?\n/).filter((l) => l.trim());
			return (
				lines.filter((l) => NEXT_RE.test(l)).length === 1 &&
				NEXT_RE.test(lines[lines.length - 1])
			);
		}
		case "longShare":
			return sent.total > 0 && sent.long / sent.total <= check.maxShare;
		case "maxWords":
			return words(text).length <= check.max;
		default:
			throw new Error(`unknown check type: ${check.type}`);
	}
}

function gradeText(def, c, text) {
	const blank = text == null || text.trim() === "";
	const s = blank ? [] : sentences(text);
	const sent = {
		long: s.filter((n) => n > LONG_WORDS).length,
		total: s.length,
	};
	const checks = {};
	for (const { key, check } of checkList(def, c))
		checks[key] = blank ? false : runCheck(check, text, sent);
	return { checks, sent, blank };
}

function decode(buf) {
	if (buf[0] === 0xff && buf[1] === 0xfe)
		return buf.slice(2).toString("utf16le");
	if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf)
		return buf.slice(3).toString("utf8");
	return buf.toString("utf8");
}

function variantDirs(dir) {
	return fs
		.readdirSync(dir, { withFileTypes: true })
		.filter((e) => e.isDirectory() && !e.name.startsWith("."))
		.map((e) => e.name)
		.sort();
}

function loadVariant(dir, ids) {
	const out = new Map();
	let ignored = 0;
	for (const f of fs.readdirSync(dir)) {
		const m = /^(.+?)(?:__(\d+))?\.txt$/.exec(f);
		if (!m || !ids.has(m[1])) {
			ignored += 1;
			continue;
		}
		out.set(
			`${m[1]}#${Number(m[2] || 1)}`,
			decode(fs.readFileSync(path.join(dir, f))),
		);
	}
	return { out, ignored };
}

function signP(a, b) {
	const n = a + b;
	if (n === 0) return 1;
	let pmf = 0.5 ** n;
	let sum = 0;
	for (let i = 0; i <= Math.min(a, b); i += 1) {
		sum += pmf;
		pmf = (pmf * (n - i)) / (i + 1);
	}
	return Math.min(1, 2 * sum);
}

function shuffle(arr, rand) {
	for (let i = arr.length - 1; i > 0; i -= 1) {
		const j = Math.floor(rand() * (i + 1));
		[arr[i], arr[j]] = [arr[j], arr[i]];
	}
	return arr;
}

function gradeDir(dir, def, seed) {
	const names = variantDirs(dir);
	if (names.length !== 2)
		throw new Error(
			`need exactly 2 variant folders in ${dir}, found ${names.length}`,
		);
	const rand = rng(seed);
	const order = rand() < 0.5 ? names : [names[1], names[0]];
	const labels = { X: order[0], Y: order[1] };
	const byId = new Map(def.cases.map((c) => [c.id, c]));
	const data = {};
	let ignored = 0;
	for (const L of ["X", "Y"]) {
		const v = loadVariant(path.join(dir, labels[L]), new Set(byId.keys()));
		data[L] = v.out;
		ignored += v.ignored;
	}
	const keys = shuffle(
		[...new Set([...data.X.keys(), ...data.Y.keys()])].sort(),
		rand,
	);
	const res = {
		seed,
		labels,
		caseCount: new Set(keys.map((k) => k.split("#")[0])).size,
		pairCount: keys.length,
		ignored,
		checkRows: [],
		pairs: [],
		wins: { X: 0, Y: 0, tie: 0 },
		noOutput: { X: 0, Y: 0 },
		identical: 0,
		sentences: { X: { long: 0, total: 0 }, Y: { long: 0, total: 0 } },
	};
	const rows = new Map();
	for (const key of keys) {
		const [id, run] = key.split("#");
		const c = byId.get(id);
		const g = {};
		for (const L of ["X", "Y"]) {
			g[L] = gradeText(def, c, data[L].get(key));
			if (g[L].blank) res.noOutput[L] += 1;
			res.sentences[L].long += g[L].sent.long;
			res.sentences[L].total += g[L].sent.total;
			for (const [k, ok] of Object.entries(g[L].checks)) {
				if (!rows.has(k))
					rows.set(k, { key: k, X: { pass: 0, n: 0 }, Y: { pass: 0, n: 0 } });
				rows.get(k)[L].n += 1;
				if (ok) rows.get(k)[L].pass += 1;
			}
		}
		const score = (L) => ({
			passed: Object.values(g[L].checks).filter(Boolean).length,
			total: Object.keys(g[L].checks).length,
		});
		const x = score("X");
		const y = score("Y");
		const winner =
			x.passed > y.passed ? "X" : y.passed > x.passed ? "Y" : "tie";
		res.wins[winner] += 1;
		if ((data.X.get(key) || "").trim() === (data.Y.get(key) || "").trim())
			res.identical += 1;
		res.pairs.push({ id, run: Number(run), X: x, Y: y, winner });
	}
	res.checkRows = [...rows.values()];
	const decisive = res.wins.X + res.wins.Y;
	res.decisive = decisive;
	res.pValue = Number(signP(res.wins.X, res.wins.Y).toFixed(6));
	res.significant = decisive >= MIN_DECISIVE && res.pValue < ALPHA;
	return res;
}

function formatReport(res, reveal = false) {
	const lines = [
		`shadibrain Blind Grader | seed=${res.seed} | pairs=${res.pairCount} | decisive=${res.decisive}`,
		`Wins: X=${res.wins.X}, Y=${res.wins.Y}, tie=${res.wins.tie} | exact sign-test p=${res.pValue} (${res.significant ? "SIGNIFICANT p<0.05" : "not significant"})`,
	];
	if (reveal) lines.push(`Key: X=${res.labels.X}, Y=${res.labels.Y}`);
	return lines.join("\n");
}

module.exports = { gradeDir, gradeText, signP, formatReport };

if (require.main === module) {
	const args = process.argv.slice(2);
	const dir = args.find((a) => !a.startsWith("--"));
	if (!dir) {
		console.error(
			"Usage: node bench/grade.js <dir> [--seed N] [--reveal] [--cases path] [--json]",
		);
		process.exit(1);
	}
	const seedIdx = args.indexOf("--seed");
	const seed =
		seedIdx >= 0
			? Number(args[seedIdx + 1]) >>> 0
			: crypto.randomInt(SEED_LIMIT);
	const casesIdx = args.indexOf("--cases");
	const casesFile =
		casesIdx >= 0 ? args[casesIdx + 1] : path.join(__dirname, "cases.json");
	const reveal = args.includes("--reveal");
	const asJson = args.includes("--json");
	const def = JSON.parse(fs.readFileSync(casesFile, "utf8"));
	const res = gradeDir(dir, def, seed);
	console.log(
		asJson ? JSON.stringify(res, null, 2) : formatReport(res, reveal),
	);
}
