#!/usr/bin/env node

// shadibrain PostToolUse Lint & Secret Dispatcher.
// Runs bounded, zero-noise checks after file edits with parallel async linter execution:
//   - Built-in 14-rule DLP secret scanner (zero external dependencies)
//   - Optional Ruff (.py), Biome (.js/.ts/.tsx/.json/.css), ast-grep, and semgrep in parallel
//   - Fast filesystem PATH resolution avoids spawning missing binaries or redundant --version probes
//   - Optional U+2014 em-dash check (only when presets.noEmDash is enabled)
// Silent (exit 0) on pass/skip; exit 2 with <=20 lines on stderr when findings occur.

const fs = require("fs");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const { loadConfig } = require("../core/config");
const { detectSecrets, readStdinAsync } = require("../core/lib");

const TOOL_TIMEOUT_MS = 4000;
const TOTAL_TIMEOUT_MS = 10000;
const MAX_BYTES = 1024 * 1024;
const MAX_LINES = 20;
const MAX_BUFFER = 2 * 1024 * 1024;
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const ASTGREP_DIR = path.join(REPO_ROOT, "rules", "astgrep");
const ASTGREP_RULES = {
	".js": path.join(ASTGREP_DIR, "javascript-smells.yml"),
	".mjs": path.join(ASTGREP_DIR, "javascript-smells.yml"),
	".cjs": path.join(ASTGREP_DIR, "javascript-smells.yml"),
	".ts": path.join(ASTGREP_DIR, "typescript-smells.yml"),
	".mts": path.join(ASTGREP_DIR, "typescript-smells.yml"),
	".cts": path.join(ASTGREP_DIR, "typescript-smells.yml"),
	".tsx": path.join(ASTGREP_DIR, "tsx-smells.yml"),
	".jsx": path.join(ASTGREP_DIR, "tsx-smells.yml"),
	".py": path.join(ASTGREP_DIR, "python-smells.yml"),
};
const SEMGREP_RULES = path.join(
	REPO_ROOT,
	"rules",
	"semgrep",
	"shadibrain-security.yml",
);
const SEMGREP_EXT = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py"]);
const SKIP_RE =
	/(?:^|\/)(?:node_modules|\.git|dist|build|\.next|coverage)(?:\/|$)/i;
const BIOME_EXT = new Set([".js", ".jsx", ".ts", ".tsx", ".json", ".css"]);
const EMDASH_EXT = new Set([".md", ".ts", ".tsx", ".js", ".html", ".css"]);
const BIOME_CFG = ["biome.json", "biome.jsonc"];
const RUFF_CFG = ["ruff.toml", ".ruff.toml"];
const ESLINT_CFG = [
	"eslint.config.js",
	"eslint.config.mjs",
	"eslint.config.cjs",
	"eslint.config.ts",
	"eslint.config.mts",
	"eslint.config.cts",
	".eslintrc",
	".eslintrc.js",
	".eslintrc.cjs",
	".eslintrc.json",
	".eslintrc.yml",
	".eslintrc.yaml",
];

function resolveBinary(name) {
	return lookupBinary(name).candidate;
}

function lookupBinary(name) {
	let inaccessible = false;
	const binDir = (process.env.SHADIBRAIN_BIN_DIR || "").trim();
	const exts =
		process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
	const dirs = [binDir, ...String(process.env.PATH || "").split(path.delimiter)]
		.filter(Boolean);
	for (const d of dirs) {
		for (const ext of exts) {
			const cand = path.join(d, name + ext);
			try {
				if (fs.statSync(cand).isFile()) return { candidate: cand };
			} catch (err) {
				if (err.code !== "ENOENT" && err.code !== "ENOTDIR") inaccessible = true;
			}
		}
	}
	return { candidate: null, inaccessible };
}

function toolFailure(name, reason) {
	return name === "semgrep" ? { failure: reason } : null;
}

function execTool(name, args, deadline) {
	const rem = deadline - Date.now();
	const { candidate, inaccessible } = lookupBinary(name);
	if (!candidate) return inaccessible ? toolFailure(name, "tool inaccessible") : null;
	if (rem < 150) return toolFailure(name, "timeout");
	const r = spawnSync(candidate, args, {
		encoding: "utf8",
		timeout: Math.min(TOOL_TIMEOUT_MS, rem),
		windowsHide: true,
		maxBuffer: MAX_BUFFER,
	});
	if (!r.error) return r;
	return toolFailure(name, r.error.code === "ETIMEDOUT" ? "timeout" : "execution failed");
}

function execToolAsync(name, args, deadline) {
	const rem = deadline - Date.now();
	const { candidate, inaccessible } = lookupBinary(name);
	if (!candidate) return Promise.resolve(inaccessible ? toolFailure(name, "tool inaccessible") : null);
	if (rem < 150) return Promise.resolve(toolFailure(name, "timeout"));
	const timeoutMs = Math.min(TOOL_TIMEOUT_MS, rem);

	return new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		let settled = false;
		let timer;
		const finish = (val) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(val);
		};
		let child;
		try {
			child = spawn(candidate, args, {
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
			});
		} catch {
			return finish(toolFailure(name, "execution failed"));
		}
		timer = setTimeout(() => {
			try {
				child.kill();
			} catch (err) {
				void err;
			}
			finish(toolFailure(name, "timeout"));
		}, timeoutMs);
		child.stdout.on("data", (chunk) => {
			if (stdout.length < MAX_BUFFER) stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk) => {
			if (stderr.length < MAX_BUFFER) stderr += chunk.toString("utf8");
		});
		child.on("error", () => finish(toolFailure(name, "execution failed")));
		child.on("close", (status) => finish({ status, stdout, stderr }));
	});
}

function hasRuffConfig(startDir) {
	let dir = path.resolve(startDir);
	for (let i = 0; i < 32; i++) {
		if (RUFF_CFG.some((f) => fs.existsSync(path.join(dir, f)))) return true;
		const pyproject = path.join(dir, "pyproject.toml");
		if (fs.existsSync(pyproject)) {
			try {
				if (
					/^\s*\[\s*tool\.ruff(?:\s*\.|\s*\])/m.test(
						fs.readFileSync(pyproject, "utf8"),
					)
				)
					return true;
			} catch (err) {
				void err;
			}
		}
		if (fs.existsSync(path.join(dir, ".git"))) break;
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return false;
}

function shouldRunBiome(startDir) {
	let dir = path.resolve(startDir);
	let sawEslint = false;
	for (let i = 0; i < 32; i++) {
		if (BIOME_CFG.some((f) => fs.existsSync(path.join(dir, f)))) return true;
		if (!sawEslint) {
			if (ESLINT_CFG.some((f) => fs.existsSync(path.join(dir, f))))
				sawEslint = true;
			else if (fs.existsSync(path.join(dir, "package.json"))) {
				try {
					if (
						JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))
							?.eslintConfig
					)
						sawEslint = true;
				} catch (err) {
					void err;
				}
			}
		}
		if (fs.existsSync(path.join(dir, ".git"))) break;
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return !sawEslint;
}

let cachedAstGrepBin = undefined;

function resolveAstGrepBin(deadline) {
	if (cachedAstGrepBin !== undefined) return cachedAstGrepBin;
	// Prefer explicit `ast-grep` binary directly (unambiguous, 0 subprocess version probe)
	if (resolveBinary("ast-grep")) {
		cachedAstGrepBin = "ast-grep";
		return "ast-grep";
	}
	// On Unix `sg` can be shadow-utils setgid, so verify `--version` only when `sg` exists on PATH
	if (resolveBinary("sg")) {
		if (process.platform === "win32") {
			cachedAstGrepBin = "sg";
			return "sg";
		}
		const r = execTool("sg", ["--version"], deadline);
		if (
			r &&
			r.status === 0 &&
			/ast-grep/i.test(`${r.stdout || ""}${r.stderr || ""}`)
		) {
			cachedAstGrepBin = "sg";
			return "sg";
		}
	}
	cachedAstGrepBin = null;
	return null;
}

function parseRuffOutput(r) {
	const findings = [];
	if (r && r.status !== 0) {
		for (const line of (r.stdout || "").split(/\r?\n/)) {
			const t = line.trim();
			if (t && !/^Found \d+ error/i.test(t) && !/^\[\*\]/.test(t))
				findings.push(`[ruff] ${t}`);
		}
	}
	return findings;
}

function parseBiomeOutput(r, base) {
	const findings = [];
	if (r && r.status !== 0) {
		for (const line of (r.stdout || "").split(/\r?\n/)) {
			const m = /^::error\s+([^:]+)::(.*)$/.exec(line.trim());
			if (!m) continue;
			const rule = (/title=([^,]+)/.exec(m[1])?.[1] || "biome").trim();
			const ln = /line=(\d+)/.exec(m[1])?.[1] || "1";
			findings.push(`[biome] ${base}:${ln}: [${rule}] ${m[2].trim()}`);
		}
	}
	return findings;
}

function parseAstGrepOutput(r, base) {
	if (!r || !r.stdout) return [];
	let matches;
	try {
		matches = JSON.parse(r.stdout);
	} catch {
		return [];
	}
	if (!Array.isArray(matches)) return [];
	return matches.map((m) => {
		const ln = (m?.range?.start?.line ?? 0) + 1;
		const id = m?.ruleId || "ast-grep";
		const msg = String(m?.message || "structural smell").trim();
		return `[ast-grep] ${base}:${ln}: [${id}] ${msg}`;
	});
}

function parseSemgrepOutput(r, base) {
	if (!r) return [];
	const incomplete = (reason) => [
		`[semgrep] ${base}:1: [semgrep-incomplete] Scan incomplete: ${reason}`,
	];
	if (r.failure) return incomplete(r.failure);
	const failure = r.status !== 0 ? "execution failed" : undefined;
	let parsed;
	try {
		parsed = JSON.parse(r.stdout);
	} catch {
		return incomplete(failure ?? "invalid JSON");
	}
	if (!Array.isArray(parsed?.results)) return incomplete(failure ?? "invalid results");
	const findings = [];
	let reason = failure;
	if (!reason && parsed.errors !== undefined) {
		if (!Array.isArray(parsed.errors)) reason = "invalid diagnostics";
		else if (parsed.errors.some((diagnostic) => {
			const level = diagnostic?.level;
			return typeof level !== "string" || !["warn", "warning", "info"].includes(level.toLowerCase());
		})) reason = "scanner error";
	}
	for (const item of parsed.results) {
		const line = item?.start?.line;
		const id = item?.check_id;
		const message = item?.extra?.message;
		if (!Number.isSafeInteger(line) || line < 1 ||
			typeof id !== "string" || !id.trim() || /[\]\r\n]/.test(id) ||
			typeof message !== "string") {
			reason ??= "invalid result";
			continue;
		}
		const msg = message.trim() || "security finding";
		findings.push(`[semgrep] ${base}:${line}: [${id}] ${msg}`);
	}
	return reason ? findings.concat(incomplete(reason)) : findings;
}

function runAstGrep(filePath, deadline) {
	const ext = path.extname(filePath).toLowerCase();
	const ruleFile = ASTGREP_RULES[ext];
	if (!ruleFile || !fs.existsSync(ruleFile)) return [];
	const bin = resolveAstGrepBin(deadline);
	if (!bin) return [];
	const base = path.basename(filePath);
	const args = ["scan", "--rule", ruleFile, "--json=compact", filePath];
	return parseAstGrepOutput(execTool(bin, args, deadline), base);
}

async function runAstGrepAsync(filePath, deadline) {
	const ext = path.extname(filePath).toLowerCase();
	const ruleFile = ASTGREP_RULES[ext];
	if (!ruleFile || !fs.existsSync(ruleFile)) return [];
	const bin = resolveAstGrepBin(deadline);
	if (!bin) return [];
	const base = path.basename(filePath);
	const args = ["scan", "--rule", ruleFile, "--json=compact", filePath];
	return parseAstGrepOutput(await execToolAsync(bin, args, deadline), base);
}

function runSemgrep(filePath, deadline) {
	const ext = path.extname(filePath).toLowerCase();
	if (!SEMGREP_EXT.has(ext) || !fs.existsSync(SEMGREP_RULES)) return [];
	const base = path.basename(filePath);
	const r = execTool(
		"semgrep",
		[
			"scan",
			"--config",
			SEMGREP_RULES,
			"--json",
			"--quiet",
			"--metrics=off",
			filePath,
		],
		deadline,
	);
	return parseSemgrepOutput(r, base);
}

async function runSemgrepAsync(filePath, deadline) {
	const ext = path.extname(filePath).toLowerCase();
	if (!SEMGREP_EXT.has(ext) || !fs.existsSync(SEMGREP_RULES)) return [];
	const base = path.basename(filePath);
	const r = await execToolAsync(
		"semgrep",
		[
			"scan",
			"--config",
			SEMGREP_RULES,
			"--json",
			"--quiet",
			"--metrics=off",
			filePath,
		],
		deadline,
	);
	return parseSemgrepOutput(r, base);
}

function runInProcessChecks(filePath, cfg) {
	const findings = [];
	const ext = path.extname(filePath).toLowerCase();
	const base = path.basename(filePath);
	let text = "";
	try {
		text = fs.readFileSync(filePath, "utf8");
	} catch {
		return { ok: false, findings };
	}

	if (
		!/(?:^|\/)(?:tests?|fixtures?)(?:\/|$)/i.test(filePath.replace(/\\/g, "/"))
	) {
		const secrets = detectSecrets(text);
		for (const s of secrets) {
			findings.push(`[dlp] ${base}: detected ${s.id} [REDACTED]`);
		}
	}

	if (cfg.presets.noEmDash && EMDASH_EXT.has(ext) && text.includes("\u2014")) {
		text.split(/\r?\n/).forEach((line, idx) => {
			if (line.includes("\u2014"))
				findings.push(
					`[preset:no-em-dash] ${base}:${idx + 1}: U+2014 em dash found`,
				);
		});
	}

	return { ok: true, findings };
}

function buildLangLinterSpec(filePath, autoFix) {
	const ext = path.extname(filePath).toLowerCase();
	const base = path.basename(filePath);
	if (ext === ".py") {
		const args = ["check", "--output-format", "concise", "--no-cache"];
		if (autoFix) args.push("--fix");
		if (!hasRuffConfig(path.dirname(filePath))) args.push("--select", "F,E9");
		args.push(filePath);
		return { bin: "ruff", args, parse: parseRuffOutput };
	}
	if (BIOME_EXT.has(ext) && shouldRunBiome(path.dirname(filePath))) {
		const args = autoFix
			? [
					"check",
					"--write",
					"--reporter=github",
					"--diagnostic-level=error",
					filePath,
				]
			: ["lint", "--reporter=github", "--diagnostic-level=error", filePath];
		return { bin: "biome", args, parse: (r) => parseBiomeOutput(r, base) };
	}
	return null;
}

function checkFile(filePath, cfg) {
	const deadline = Date.now() + TOTAL_TIMEOUT_MS;
	const autoFix = process.env.SHADIBRAIN_AUTOFIX === "1";
	const { ok, findings } = runInProcessChecks(filePath, cfg);
	if (!ok) return findings;

	const langSpec = buildLangLinterSpec(filePath, autoFix);
	if (langSpec) {
		findings.push(
			...langSpec.parse(execTool(langSpec.bin, langSpec.args, deadline)),
		);
	}
	if (process.env.SHADIBRAIN_ASTGREP === "1" || cfg?.guards?.astGrep) {
		findings.push(...runAstGrep(filePath, deadline));
	}
	if (process.env.SHADIBRAIN_SEMGREP === "1" || cfg?.guards?.semgrep) {
		findings.push(...runSemgrep(filePath, deadline));
	}
	return findings;
}

async function checkFileAsync(filePath, cfg) {
	const deadline = Date.now() + TOTAL_TIMEOUT_MS;
	const autoFix = process.env.SHADIBRAIN_AUTOFIX === "1";
	const { ok, findings } = runInProcessChecks(filePath, cfg);
	if (!ok) return findings;

	const tasks = [];
	const langSpec = buildLangLinterSpec(filePath, autoFix);
	if (langSpec) {
		tasks.push(
			execToolAsync(langSpec.bin, langSpec.args, deadline).then((r) =>
				langSpec.parse(r),
			),
		);
	}
	if (process.env.SHADIBRAIN_ASTGREP === "1" || cfg?.guards?.astGrep) {
		tasks.push(runAstGrepAsync(filePath, deadline));
	}
	if (process.env.SHADIBRAIN_SEMGREP === "1" || cfg?.guards?.semgrep) {
		tasks.push(runSemgrepAsync(filePath, deadline));
	}

	if (tasks.length) {
		const groups = await Promise.all(tasks);
		for (const g of groups) findings.push(...g);
	}
	return findings;
}

async function main() {
	const cfg = loadConfig();
	if (!cfg.guards.lintGate) return;
	const raw = (await readStdinAsync()).trim();
	if (!raw) return;
	let data;
	try {
		data = JSON.parse(raw.replace(/^\uFEFF/, ""));
	} catch {
		return;
	}
	if (data?.error) return;

	const rawPath = data?.tool_input?.file_path || data?.tool_input?.path;
	if (typeof rawPath !== "string" || !rawPath) return;
	const filePath = path.resolve(data.cwd || process.cwd(), rawPath);
	if (SKIP_RE.test(filePath.replace(/\\/g, "/"))) return;

	let stat;
	try {
		stat = fs.statSync(filePath);
	} catch {
		return;
	}
	if (!stat.isFile() || stat.size > MAX_BYTES) return;

	const findings = await checkFileAsync(filePath, cfg);
	if (findings.length) {
		const out =
			findings.length > MAX_LINES
				? [
						...findings.slice(0, MAX_LINES - 1),
						`... (${findings.length - MAX_LINES + 1} more findings)`,
					]
				: findings;
		process.stderr.write(out.join("\n") + "\n");
		process.exit(2);
	}
}

module.exports = {
	checkFile,
	checkFileAsync,
	resolveBinary,
	hasRuffConfig,
	shouldRunBiome,
	runAstGrep,
	runAstGrepAsync,
	runSemgrep,
	runSemgrepAsync,
	ASTGREP_RULES,
	SEMGREP_RULES,
};

if (require.main === module) {
	main().catch(() => process.exit(0));
}
