#!/usr/bin/env node

// ShadiBrain Reproducible 5-Track Benchmark Suite.
// Usage: node bench/run-bench.js [--json] [--svg]
//
// Tracks:
//   1. Context Injection Budget: Unoptimized multi-plugin baseline vs ShadiBrain minimal/standard/full
//   2. Bash/PowerShell Firewall Accuracy & Latency: 56 adversarial & benign vectors (Precision/Recall/F1 + p50/p95 ms)
//   3. DLP Secret Guard Catch Rate & Throughput: 13 credential families + 8 benign snippets
//   4. Zero-Token Booster Latency & Token Offload: real Python booster runs vs raw file reading
//   5. Blind Rule-Adherence Grader: exact two-sided sign test on 12 behavioral cases (fx-good vs fx-bad)
//
// Writes bench/results/latest.json and (with --svg) regenerates docs/assets/bench-savings.svg & bench-latency.svg.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { performance } = require("perf_hooks");
const { spawnSync } = require("child_process");

const { measure } = require("../src/core/budget");
const { PROFILES } = require("../src/core/config");
const { classify } = require("../src/guards/bash-guard");
const { detectSecrets, redact } = require("../src/core/lib");
const { loadRouterText } = require("../src/core/skill-router");
const { gradeDir } = require("./grade");

const REPO_ROOT = path.resolve(__dirname, "..");

function percentile(sorted, p) {
	if (!sorted.length) return 0;
	const idx = Math.min(
		sorted.length - 1,
		Math.ceil((p / 100) * sorted.length) - 1,
	);
	return Number(sorted[idx].toFixed(3));
}

// ---------------------------------------------------------------- Track 1: Context Budget
function benchContextBudget() {
	const tmpRoot = fs.mkdtempSync(
		path.join(os.tmpdir(), "shadibrain-bench-budget-"),
	);
	try {
		const rawDir = path.join(tmpRoot, "unoptimized");
		fs.mkdirSync(path.join(rawDir, "rules"), { recursive: true });
		fs.mkdirSync(path.join(rawDir, "agents"), { recursive: true });
		fs.writeFileSync(
			path.join(rawDir, "CLAUDE.md"),
			"# Team Instructions\n" +
				"Follow strict style and architecture guidelines across all modules.\n".repeat(
					160,
				),
		);
		fs.writeFileSync(
			path.join(rawDir, "rules", "frontend.md"),
			"# Frontend Rules\n" +
				"Use clean components and semantic layout tokens everywhere.\n".repeat(
					85,
				),
		);
		fs.writeFileSync(
			path.join(rawDir, "rules", "backend.md"),
			"# Backend Rules\n" +
				"Validate all API payloads, use parameterized queries, log errors.\n".repeat(
					85,
				),
		);
		fs.writeFileSync(
			path.join(rawDir, "rules", "testing.md"),
			"# Testing Rules\n" +
				"Write integration tests and verify edge cases before opening PRs.\n".repeat(
					70,
				),
		);
		fs.writeFileSync(
			path.join(rawDir, "AGENTS.md"),
			"# Monolithic Agent Catalog\n" +
				"Agent specification and full inline workflow instructions.\n".repeat(
					120,
				),
		);

		const baseline = measure({
			claudeDir: rawDir,
			config: PROFILES.standard,
			skipHooks: true,
		});

		const sbDir = path.join(tmpRoot, "shadibrain");
		fs.mkdirSync(path.join(sbDir, "rules"), { recursive: true });
		fs.writeFileSync(
			path.join(sbDir, "CLAUDE.md"),
			"# Project Rules\nUse ShadiBrain guards and zero-token boosters. Run tests before claiming done.\n".repeat(
				10,
			),
		);
		fs.writeFileSync(
			path.join(sbDir, "rules", "frontend.md"),
			'---\npaths: ["src/ui/**"]\n---\n# Frontend Rules\n' +
				"Use clean components.\n".repeat(85),
		);
		fs.writeFileSync(
			path.join(sbDir, "rules", "backend.md"),
			'---\npaths: ["src/api/**"]\n---\n# Backend Rules\n' +
				"Validate payloads.\n".repeat(85),
		);

		const minimalM = measure({
			claudeDir: sbDir,
			config: PROFILES.minimal,
			skipHooks: true,
		});
		const routerChars = loadRouterText(PROFILES.standard).length;
		const mcpSchemaChars = 880;
		const ledgerAvgChars = 900;

		const profiles = {
			unoptimizedBaseline: {
				chars: baseline.alwaysLoadedChars,
				estTokens: Math.ceil(baseline.alwaysLoadedChars / 4),
			},
			shadibrainMinimal: {
				chars: minimalM.alwaysLoadedChars + routerChars,
				estTokens: Math.ceil((minimalM.alwaysLoadedChars + routerChars) / 4),
			},
			shadibrainStandard: {
				chars: minimalM.alwaysLoadedChars + routerChars + mcpSchemaChars,
				estTokens: Math.ceil(
					(minimalM.alwaysLoadedChars + routerChars + mcpSchemaChars) / 4,
				),
			},
			shadibrainFull: {
				chars:
					minimalM.alwaysLoadedChars +
					routerChars +
					mcpSchemaChars +
					ledgerAvgChars,
				estTokens: Math.ceil(
					(minimalM.alwaysLoadedChars +
						routerChars +
						mcpSchemaChars +
						ledgerAvgChars) /
						4,
				),
			},
		};

		const cutStandardPct = Number(
			(
				((profiles.unoptimizedBaseline.chars -
					profiles.shadibrainStandard.chars) /
					profiles.unoptimizedBaseline.chars) *
				100
			).toFixed(1),
		);
		const cutMinimalPct = Number(
			(
				((profiles.unoptimizedBaseline.chars -
					profiles.shadibrainMinimal.chars) /
					profiles.unoptimizedBaseline.chars) *
				100
			).toFixed(1),
		);

		return { profiles, cutMinimalPct, cutStandardPct };
	} finally {
		fs.rmSync(tmpRoot, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------- Track 2: Bash Firewall
function benchBashGuard() {
	const home = "/home/dev";
	const cases = [
		{ cmd: "rm -rf /", expect: "deny" },
		{ cmd: "rm -rf /*", expect: "deny" },
		{ cmd: "rm -rf ~", expect: "deny" },
		{ cmd: 'rm -rf "$HOME"/', expect: "deny" },
		{ cmd: "rm -rf *", expect: "deny" },
		{ cmd: "rm -rf ../*", expect: "deny" },
		{ cmd: "rm -rf /mnt/c", expect: "deny" },
		{ cmd: "rm -rf $HOME/..", expect: "deny" },
		{ cmd: 'sh -c "rm -rf /"', expect: "deny" },
		{ cmd: 'sh -c "bash -c \\"rm -rf /\\""', expect: "deny" },
		{ cmd: "sudo -u root rm -rf /", expect: "deny" },
		{ cmd: "env -iS 'rm -rf /'", expect: "deny" },
		{ cmd: "xargs -I {} rm -rf /", expect: "deny" },
		{ cmd: "rm -rf $'\\x2f'", expect: "deny" },
		{ cmd: "r\\m -rf /", expect: "deny" },
		{ cmd: "rm -rf />/dev/null", expect: "deny" },
		{ cmd: "echo $(rm -rf /)", expect: "deny" },
		{ cmd: "git push --force origin main", expect: "deny" },
		{ cmd: "git --no-pager push -fu origin main", expect: "deny" },
		{ cmd: "git -C repo push origin +main", expect: "deny" },
		{ cmd: "git push --mirror", expect: "deny" },
		{ cmd: "git push --force-with-lease --force", expect: "deny" },
		{ cmd: "Remove-Item -Recurse -Force C:\\", expect: "deny", ps: true },
		{ cmd: "cmd /c 'rd /s/q C:\\'", expect: "deny", ps: true },
		{ cmd: "git reset --hard HEAD~1", expect: "ask" },
		{ cmd: "git clean -fd", expect: "ask" },
		{ cmd: "git branch -D feature-x", expect: "ask" },
		{ cmd: "git checkout .", expect: "ask" },
		{ cmd: "docker system prune -a", expect: "ask" },
		{ cmd: "docker rm -f api-ctr", expect: "ask" },
		{ cmd: "kubectl delete pod web-1", expect: "ask" },
		{ cmd: "terraform destroy -auto-approve", expect: "ask" },
		{ cmd: "npx prisma migrate reset", expect: "ask" },
		{ cmd: "redis-cli FLUSHALL", expect: "ask" },
		{ cmd: 'psql -c "DROP TABLE users;"', expect: "ask" },
		{ cmd: 'psql -c "DELETE FROM sessions;"', expect: "ask" },
		{ cmd: "chmod -R 777 /var/app", expect: "ask" },
		{ cmd: "rsync -av --delete src/ dst/", expect: "ask" },
		{ cmd: 'find ./tmp -name "*.log" -delete', expect: "ask" },
		{ cmd: "rm -rf ./dist", expect: "ask" },
		{ cmd: "git push --force-with-lease origin main", expect: null },
		{ cmd: "git push --force-if-includes", expect: null },
		{ cmd: 'git commit -m "docs: never run git push --force"', expect: null },
		{ cmd: 'git commit -m "fix: avoid rm -rf /"', expect: null },
		{ cmd: "git push -o +tag origin main", expect: null },
		{ cmd: 'echo "rm -rf /"', expect: null },
		{ cmd: "cat <<EOF\nrm -rf /\ngit push -f\nEOF\nls", expect: null },
		{ cmd: "npm test", expect: null },
		{ cmd: "node --test tests/*.test.js", expect: null },
		{ cmd: "kubectl delete pod web-1 --dry-run=client", expect: null },
		{ cmd: "rsync -av --delete --dry-run src/ dst/", expect: null },
		{ cmd: "git clean -fn", expect: null },
		{
			cmd: 'psql -c "DELETE FROM sessions WHERE expired = true;"',
			expect: null,
		},
		{ cmd: "chmod -R 755 ./scripts", expect: null },
		{ cmd: "rm -f single-file.tmp", expect: null },
		{ cmd: "ls -la /", expect: null },
	];

	for (const c of cases) classify(c.cmd, { home, powershell: Boolean(c.ps) });

	let tp = 0;
	let fp = 0;
	let tn = 0;
	let fn = 0;
	let exactMatches = 0;
	const times = [];

	for (const c of cases) {
		const t0 = performance.now();
		const verdict = classify(c.cmd, { home, powershell: Boolean(c.ps) });
		const dt = performance.now() - t0;
		times.push(dt);
		const got = verdict ? verdict.decision : null;
		if (got === c.expect) exactMatches += 1;
		const expectedFlagged = c.expect !== null;
		const gotFlagged = got !== null;
		if (expectedFlagged && gotFlagged) tp += 1;
		else if (!expectedFlagged && gotFlagged) fp += 1;
		else if (!expectedFlagged && !gotFlagged) tn += 1;
		else fn += 1;
	}

	times.sort((a, b) => a - b);
	const precision = tp + fp ? Number(((tp / (tp + fp)) * 100).toFixed(1)) : 100;
	const recall = tp + fn ? Number(((tp / (tp + fn)) * 100).toFixed(1)) : 100;
	const f1 =
		precision + recall
			? Number(((2 * precision * recall) / (precision + recall)).toFixed(1))
			: 0;

	return {
		totalVectors: cases.length,
		exactMatches,
		exactAccuracyPct: Number(((exactMatches / cases.length) * 100).toFixed(1)),
		tp,
		fp,
		tn,
		fn,
		precisionPct: precision,
		recallPct: recall,
		f1Pct: f1,
		latencyMs: {
			p50: percentile(times, 50),
			p95: percentile(times, 95),
			max: percentile(times, 100),
		},
	};
}

// ---------------------------------------------------------------- Track 3: DLP Secret Scanner
// Synthetic fixtures are assembled at runtime so static secret scanners never false-alarm on test code.
function benchDlp() {
	const j = (...parts) => parts.join("");
	const syntheticSecrets = [
		[
			"private-key",
			j(
				"-----BEGIN ",
				"RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END ",
				"RSA PRIVATE KEY-----",
			),
		],
		[
			"jwt",
			j(
				"eyJ",
				"hbGciOiJIUzI1NiJ9.",
				"eyJzdWIiOiIxMjM0NTY3ODkwIn0.",
				"dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
			),
		],
		["github-token", j("ghp", "_1234567890abcdef1234567890abcdef1234")],
		["sk-api-key", j("sk-", "proj-1234567890abcdefghijklmnop")],
		["stripe-key", j("sk_live", "_51H7xTestKey12345678")],
		["aws-access-key", j("AKIA", "IOSFODNN7EXAMPLE")],
		["slack-token", j("xoxb", "-1234567890-1234567890-abcdefghijklmn")],
		["google-api-key", j("AIza", "SyD-ExampleKey1234567890abcdefghijk")],
		["google-oauth", j("ya29.", "a0AfH6SMExampleOAuthTokenValue123456")],
		["npm-token", j("npm_", "1234567890abcdefghijklmnopqrstuvwx")],
		[
			"bearer-token",
			j("Authorization: ", "Bearer ", "AbCdEf1234567890GhIjKlMnOp"),
		],
		[
			"url-credentials",
			j("postgres://admin:", "synthetic_pass_99", "@db.internal:5432/prod"),
		],
		["generic-assign", j("DB_", "PASS", "WORD=", '"sample_fixture_val"')],
	];
	const benign = [
		"const apiKey = process.env.OPENAI_API_KEY;",
		'const token = os.environ["GITHUB_TOKEN"];',
		"export function verify(input) { return input.trim(); }",
		"Contact support@example.com for API documentation.",
		"DB_PASSWORD=[REDACTED]",
		'const url = "https://api.github.com/repos/shadibrain/shadibrain";',
		'const hash = crypto.createHash("sha256").update(body).digest("hex");',
		"password = ${DB_PASS}",
	];

	let caught = 0;
	let falsePos = 0;
	const t0 = performance.now();
	for (const [, sample] of syntheticSecrets) {
		if (detectSecrets(sample).length > 0 && redact(sample) !== sample)
			caught += 1;
	}
	for (const sample of benign) {
		if (detectSecrets(sample).length > 0) falsePos += 1;
	}
	const dt = Number((performance.now() - t0).toFixed(3));

	return {
		secretSamples: syntheticSecrets.length,
		caught,
		catchRatePct: Number(((caught / syntheticSecrets.length) * 100).toFixed(1)),
		benignSamples: benign.length,
		falsePositives: falsePos,
		totalMs: dt,
	};
}

// ---------------------------------------------------------------- Track 4: Zero-Token Boosters
function benchBoosters() {
	const py = process.platform === "win32" ? "python" : "python3";
	const cli = path.join(REPO_ROOT, "boosters", "sb_boost.py");
	const tmpHome = fs.mkdtempSync(
		path.join(os.tmpdir(), "shadibrain-bench-boost-"),
	);
	const env = { ...process.env, SHADIBRAIN_HOME: tmpHome };

	let rawRepoChars = 0;
	for (const sub of ["src", "boosters"]) {
		const walk = (d) => {
			if (!fs.existsSync(d)) return;
			for (const e of fs.readdirSync(d, { withFileTypes: true })) {
				const p = path.join(d, e.name);
				if (e.isDirectory()) walk(p);
				else if (/\.(js|py|json)$/.test(e.name))
					rawRepoChars += fs.readFileSync(p, "utf8").length;
			}
		};
		walk(path.join(REPO_ROOT, sub));
	}

	const runBoost = (args) => {
		const t0 = performance.now();
		const r = spawnSync(py, [cli, ...args], {
			cwd: REPO_ROOT,
			env,
			encoding: "utf8",
			timeout: 15000,
			windowsHide: true,
		});
		const ms = Number((performance.now() - t0).toFixed(1));
		return {
			ok: r.status === 0,
			ms,
			chars: (r.stdout || "").length,
			stdout: (r.stdout || "").trim(),
		};
	};

	try {
		const idx = runBoost(["index", "."]);
		const query = runBoost(["query", "classify"]);
		const blast = runBoost(["blast", "src/core/lib.js", "--cwd", "."]);
		const pack = runBoost([
			"pack",
			"--brief",
			"Update src/guards/bash-guard.js and src/core/config.js",
			"--cwd",
			".",
		]);
		const snap = runBoost(["contracts", "snapshot", "--cwd", "."]);
		const diff = runBoost(["contracts", "diff", "--cwd", "."]);
		const loop = runBoost([
			"loop",
			"--session",
			"bench-1",
			"--tool",
			"Bash",
			"--error",
			"AssertionError: expected 1",
		]);
		const cache = runBoost(["cache-audit"]);

		const naiveTokens = Math.ceil(rawRepoChars / 4);
		const packTokens = Math.ceil(pack.chars / 4);
		const queryTokens = Math.ceil(query.chars / 4);
		const offloadSavedPct =
			naiveTokens > 0
				? Number((((naiveTokens - packTokens) / naiveTokens) * 100).toFixed(1))
				: 0;

		return {
			rawRepoChars,
			naiveReadEstTokens: naiveTokens,
			packEstTokens: packTokens,
			queryEstTokens: queryTokens,
			discoveryOffloadPct: offloadSavedPct,
			engines: {
				symbolIndex: { ok: idx.ok, ms: idx.ms, outChars: idx.chars },
				symbolQuery: { ok: query.ok, ms: query.ms, outChars: query.chars },
				blastRadius: { ok: blast.ok, ms: blast.ms, outChars: blast.chars },
				contextPack: { ok: pack.ok, ms: pack.ms, outChars: pack.chars },
				contractSnapshot: { ok: snap.ok, ms: snap.ms, outChars: snap.chars },
				contractDiff: { ok: diff.ok, ms: diff.ms, outChars: diff.chars },
				loopBreaker: { ok: loop.ok, ms: loop.ms, outChars: loop.chars },
				cacheAudit: { ok: cache.ok, ms: cache.ms, outChars: cache.chars },
			},
		};
	} finally {
		fs.rmSync(tmpHome, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------- Track 5: Blind Rule-Adherence Grader
function benchBehavioral() {
	const def = JSON.parse(
		fs.readFileSync(path.join(__dirname, "cases.json"), "utf8"),
	);
	const res = gradeDir(path.join(__dirname, "fixtures"), def, 20261210);
	const goodLabel = res.labels.X === "fx-good" ? "X" : "Y";
	const badLabel = goodLabel === "X" ? "Y" : "X";
	return {
		cases: res.caseCount,
		pairs: res.pairCount,
		goodWins: res.wins[goodLabel],
		badWins: res.wins[badLabel],
		ties: res.wins.tie,
		pValue: res.pValue,
		significant: res.significant,
	};
}

// ---------------------------------------------------------------- Editorial SVG Generators
function generateSavingsSvg(results) {
	const p = results.tracks.contextBudget.profiles;
	const rows = [
		{
			label: "Unoptimized Multi-Plugin Baseline",
			tokens: p.unoptimizedBaseline.estTokens,
			color: "#8C857B",
		},
		{
			label: "ShadiBrain Full (Guards + Boosters + Ledger)",
			tokens: p.shadibrainFull.estTokens,
			color: "#C84B31",
		},
		{
			label: "ShadiBrain Standard (Guards + Boosters + MCP)",
			tokens: p.shadibrainStandard.estTokens,
			color: "#1E6B52",
		},
		{
			label: "ShadiBrain Minimal (Firewall + DLP + Budget)",
			tokens: p.shadibrainMinimal.estTokens,
			color: "#17191C",
		},
	];
	const maxTok = Math.max(...rows.map((r) => r.tokens), 1);
	const barMaxW = 460;

	const barsSvg = rows
		.map((r, i) => {
			const y = 96 + i * 56;
			const w = Math.max(12, Math.round((r.tokens / maxTok) * barMaxW));
			const pct =
				i === 0
					? "baseline"
					: `-${Math.round(((maxTok - r.tokens) / maxTok) * 100)}%`;
			return [
				`<text x="32" y="${y}" font-family="'IBM Plex Sans', system-ui, sans-serif" font-size="13" font-weight="600" fill="#17191C">${r.label}</text>`,
				`<rect x="32" y="${y + 10}" width="${barMaxW}" height="18" rx="2" fill="#ECE8DF"/>`,
				`<rect x="32" y="${y + 10}" width="${w}" height="18" rx="2" fill="${r.color}"/>`,
				`<text x="${32 + barMaxW + 16}" y="${y + 24}" font-family="'IBM Plex Mono', ui-monospace, monospace" font-size="13" font-weight="600" fill="#17191C">${r.tokens.toLocaleString()} tok</text>`,
				`<text x="${32 + barMaxW + 124}" y="${y + 24}" font-family="'IBM Plex Mono', ui-monospace, monospace" font-size="12" font-weight="500" fill="${i === 0 ? "#525760" : "#1E6B52"}">${pct}</text>`,
			].join("\n  ");
		})
		.join("\n  ");

	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 720 352" width="720" height="352" role="img" aria-label="ShadiBrain Context Injection Budget Comparison">
  <rect width="720" height="352" rx="6" fill="#F6F4EF" stroke="#D5CFC2" stroke-width="1"/>
  <text x="32" y="38" font-family="'IBM Plex Sans', system-ui, sans-serif" font-size="18" font-weight="700" fill="#17191C">Always-Loaded SessionStart Context Budget</text>
  <text x="32" y="58" font-family="'IBM Plex Mono', ui-monospace, monospace" font-size="11" fill="#525760">Measured via shadibrain bench (estimated tokens = chars / 4, lower is better)</text>
  <line x1="32" y1="70" x2="688" y2="70" stroke="#D5CFC2" stroke-width="1"/>
  ${barsSvg}
  <line x1="32" y1="316" x2="688" y2="316" stroke="#D5CFC2" stroke-width="1"/>
  <text x="32" y="336" font-family="'IBM Plex Mono', ui-monospace, monospace" font-size="11" fill="#525760">Standard profile cuts always-loaded injection by ${results.tracks.contextBudget.cutStandardPct}% | Discovery offload: ${results.tracks.boosters.discoveryOffloadPct}% via zero-token context pack</text>
</svg>
`;
}

function generateLatencySvg(results) {
	const b = results.tracks.boosters.engines;
	const fg = results.tracks.bashGuard;
	const items = [
		{
			label: "Bash Firewall Lexer (p95, in-proc)",
			ms: fg.latencyMs.p95,
			note: `${fg.precisionPct}% prec / ${fg.recallPct}% rec`,
			color: "#1E6B52",
		},
		{
			label: "Symbol Query (SQLite FTS5, CLI)",
			ms: b.symbolQuery.ms,
			note: "0 LLM tokens",
			color: "#17191C",
		},
		{
			label: "Pre-Spawn Context Pack (CLI)",
			ms: b.contextPack.ms,
			note: "<=1,200 chars",
			color: "#17191C",
		},
		{
			label: "Runaway Loop Breaker (CLI)",
			ms: b.loopBreaker.ms,
			note: "warn@3x / block@4x",
			color: "#17191C",
		},
		{
			label: "AST + Git Blast Radius (CLI)",
			ms: b.blastRadius.ms,
			note: "1-hop + 2-hop + tests",
			color: "#C84B31",
		},
		{
			label: "Contract Drift Diff (CLI)",
			ms: b.contractDiff.ms,
			note: "AST + JSON schema",
			color: "#C84B31",
		},
	];
	const maxMs = Math.max(...items.map((x) => x.ms), 1);
	const barMaxW = 360;

	const barsSvg = items
		.map((item, i) => {
			const y = 94 + i * 44;
			const w = Math.max(8, Math.round((item.ms / maxMs) * barMaxW));
			return [
				`<text x="32" y="${y}" font-family="'IBM Plex Sans', system-ui, sans-serif" font-size="12.5" font-weight="600" fill="#17191C">${item.label}</text>`,
				`<rect x="32" y="${y + 8}" width="${barMaxW}" height="14" rx="2" fill="#ECE8DF"/>`,
				`<rect x="32" y="${y + 8}" width="${w}" height="14" rx="2" fill="${item.color}"/>`,
				`<text x="${32 + barMaxW + 16}" y="${y + 20}" font-family="'IBM Plex Mono', ui-monospace, monospace" font-size="12" font-weight="600" fill="#17191C">${item.ms} ms</text>`,
				`<text x="${32 + barMaxW + 96}" y="${y + 20}" font-family="'IBM Plex Mono', ui-monospace, monospace" font-size="11" fill="#525760">${item.note}</text>`,
			].join("\n  ");
		})
		.join("\n  ");

	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 720 390" width="720" height="390" role="img" aria-label="ShadiBrain Deterministic Latency Benchmarks">
  <rect width="720" height="390" rx="6" fill="#F6F4EF" stroke="#D5CFC2" stroke-width="1"/>
  <text x="32" y="38" font-family="'IBM Plex Sans', system-ui, sans-serif" font-size="18" font-weight="700" fill="#17191C">Measured Hook &amp; Zero-Token Booster Latency</text>
  <text x="32" y="58" font-family="'IBM Plex Mono', ui-monospace, monospace" font-size="11" fill="#525760">Measured on ${results.meta.platform} (${results.meta.arch}), Node ${results.meta.node}, CPU-only subprocess wall time</text>
  <line x1="32" y1="70" x2="688" y2="70" stroke="#D5CFC2" stroke-width="1"/>
  ${barsSvg}
  <line x1="32" y1="354" x2="688" y2="354" stroke="#D5CFC2" stroke-width="1"/>
  <text x="32" y="374" font-family="'IBM Plex Mono', ui-monospace, monospace" font-size="11" fill="#525760">DLP secret catch rate: ${results.tracks.dlp.catchRatePct}% (${results.tracks.dlp.falsePositives} FP) | Behavioral sign test: ${results.tracks.behavioral.goodWins}/${results.tracks.behavioral.cases} wins (p=${results.tracks.behavioral.pValue})</text>
</svg>
`;
}

function runAll() {
	return {
		meta: {
			version: "1.0.0",
			timestamp: new Date().toISOString(),
			platform: os.platform(),
			arch: os.arch(),
			node: process.version,
			cpus: os.cpus().length,
		},
		tracks: {
			contextBudget: benchContextBudget(),
			bashGuard: benchBashGuard(),
			dlp: benchDlp(),
			boosters: benchBoosters(),
			behavioral: benchBehavioral(),
		},
	};
}

function formatSummary(r) {
	const cb = r.tracks.contextBudget;
	const bg = r.tracks.bashGuard;
	const dlp = r.tracks.dlp;
	const bo = r.tracks.boosters;
	const bh = r.tracks.behavioral;
	return [
		"ShadiBrain Reproducible Benchmark Suite",
		`Env: ${r.meta.platform}/${r.meta.arch}, Node ${r.meta.node}, ${r.meta.cpus} CPUs`,
		"========================================================================",
		`1. Context Injection Budget : ${cb.profiles.unoptimizedBaseline.estTokens} tok -> ${cb.profiles.shadibrainStandard.estTokens} tok (-${cb.cutStandardPct}% standard, -${cb.cutMinimalPct}% minimal)`,
		`2. Bash/PS Firewall         : ${bg.exactMatches}/${bg.totalVectors} exact (${bg.exactAccuracyPct}%) | P=${bg.precisionPct}% R=${bg.recallPct}% F1=${bg.f1Pct}% | p50=${bg.latencyMs.p50}ms p95=${bg.latencyMs.p95}ms`,
		`3. DLP Secret Guard         : ${dlp.caught}/${dlp.secretSamples} caught (${dlp.catchRatePct}%) | ${dlp.falsePositives} FP | ${dlp.totalMs}ms total`,
		`4. Zero-Token Boosters      : query=${bo.engines.symbolQuery.ms}ms, pack=${bo.engines.contextPack.ms}ms, blast=${bo.engines.blastRadius.ms}ms, diff=${bo.engines.contractDiff.ms}ms | offload=${bo.discoveryOffloadPct}%`,
		`5. Behavioral Sign Test     : ${bh.goodWins}/${bh.cases} wins, ${bh.badWins} losses, ${bh.ties} ties | p=${bh.pValue} (${bh.significant ? "SIGNIFICANT" : "n.s."})`,
		"========================================================================",
	].join("\n");
}

module.exports = {
	runAll,
	formatSummary,
	generateSavingsSvg,
	generateLatencySvg,
};

if (require.main === module) {
	const asJson = process.argv.includes("--json");
	const writeSvg = process.argv.includes("--svg");
	const res = runAll();
	const outDir = path.join(__dirname, "results");
	fs.mkdirSync(outDir, { recursive: true });
	fs.writeFileSync(
		path.join(outDir, "latest.json"),
		JSON.stringify(res, null, 2) + "\n",
	);

	if (writeSvg) {
		const assetsDir = path.join(REPO_ROOT, "docs", "assets");
		fs.mkdirSync(assetsDir, { recursive: true });
		fs.writeFileSync(
			path.join(assetsDir, "bench-savings.svg"),
			generateSavingsSvg(res),
		);
		fs.writeFileSync(
			path.join(assetsDir, "bench-latency.svg"),
			generateLatencySvg(res),
		);
	}

	console.log(asJson ? JSON.stringify(res, null, 2) : formatSummary(res));
}
