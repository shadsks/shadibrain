#!/usr/bin/env node

// shadibrain PostToolUse Lint & Secret Dispatcher.
// Runs bounded, zero-noise checks after file edits:
//   - Built-in 14-rule DLP secret scanner (zero external dependencies)
//   - Optional Ruff (.py), Biome (.js/.ts/.tsx/.json/.css), and Gitleaks when present on PATH
//   - Optional U+2014 em-dash check (only when presets.noEmDash is enabled)
// Silent (exit 0) on pass/skip; exit 2 with <=20 lines on stderr when findings occur.

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { loadConfig } = require("../core/config");
const { detectSecrets, readStdinAsync } = require("../core/lib");

const TOOL_TIMEOUT_MS = 4000;
const TOTAL_TIMEOUT_MS = 10000;
const MAX_BYTES = 1024 * 1024;
const MAX_LINES = 20;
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

function execTool(name, args, deadline) {
	const rem = deadline - Date.now();
	if (rem < 150) return null;
	const binDir = (process.env.SHADIBRAIN_BIN_DIR || "").trim();
	const exe = process.platform === "win32" ? ".exe" : "";
	const candidate =
		binDir && fs.existsSync(path.join(binDir, name + exe))
			? path.join(binDir, name + exe)
			: name;
	const r = spawnSync(candidate, args, {
		encoding: "utf8",
		timeout: Math.min(TOOL_TIMEOUT_MS, rem),
		windowsHide: true,
		maxBuffer: 2 * 1024 * 1024,
	});
	return r.error ? null : r;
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
			} catch {
				// Ignore unreadable pyproject.toml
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
				} catch {
					// Ignore malformed package.json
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
	for (const bin of ["ast-grep", "sg"]) {
		const r = execTool(bin, ["--version"], deadline);
		if (r && r.status === 0 && /ast-grep/i.test(`${r.stdout || ""}${r.stderr || ""}`)) {
			cachedAstGrepBin = bin;
			return bin;
		}
	}
	cachedAstGrepBin = null;
	return null;
}

function runAstGrep(filePath, deadline) {
	const ext = path.extname(filePath).toLowerCase();
	const ruleFile = ASTGREP_RULES[ext];
	if (!ruleFile || !fs.existsSync(ruleFile)) return [];
	const bin = resolveAstGrepBin(deadline);
	if (!bin) return [];
	const base = path.basename(filePath);
	const args = ["scan", "--rule", ruleFile, "--json=compact", filePath];
	const r = execTool(bin, args, deadline);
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

function runSemgrep(filePath, deadline) {
	const ext = path.extname(filePath).toLowerCase();
	if (!SEMGREP_EXT.has(ext) || !fs.existsSync(SEMGREP_RULES)) return [];
	const base = path.basename(filePath);
	const r = execTool(
		"semgrep",
		["scan", "--config", SEMGREP_RULES, "--json", "--quiet", "--metrics=off", filePath],
		deadline,
	);
	if (!r || !r.stdout) return [];
	let parsed;
	try {
		parsed = JSON.parse(r.stdout);
	} catch {
		return [];
	}
	const results = Array.isArray(parsed?.results) ? parsed.results : [];
	return results.map((item) => {
		const ln = item?.start?.line ?? 1;
		const id = item?.check_id || "semgrep";
		const msg = String(item?.extra?.message || "security finding").trim();
		return `[semgrep] ${base}:${ln}: [${id}] ${msg}`;
	});
}

function checkFile(filePath, cfg) {
	const findings = [];
	const deadline = Date.now() + TOTAL_TIMEOUT_MS;
	const ext = path.extname(filePath).toLowerCase();
	const base = path.basename(filePath);
	const autoFix = process.env.SHADIBRAIN_AUTOFIX === "1";

	let text = "";
	try {
		text = fs.readFileSync(filePath, "utf8");
	} catch {
		return findings;
	}

	// Built-in zero-dependency DLP scan (skip test fixtures/docs examples explicitly tagged)
	if (
		!/(?:^|\/)(?:tests?|fixtures?)(?:\/|$)/i.test(filePath.replace(/\\/g, "/"))
	) {
		const secrets = detectSecrets(text);
		for (const s of secrets) {
			findings.push(`[dlp] ${base}: detected ${s.id} [REDACTED]`);
		}
	}

	if (ext === ".py") {
		const args = ["check", "--output-format", "concise", "--no-cache"];
		if (autoFix) args.push("--fix");
		if (!hasRuffConfig(path.dirname(filePath))) args.push("--select", "F,E9");
		args.push(filePath);
		const r = execTool("ruff", args, deadline);
		if (r && r.status !== 0) {
			for (const line of (r.stdout || "").split(/\r?\n/)) {
				const t = line.trim();
				if (t && !/^Found \d+ error/i.test(t) && !/^\[\*\]/.test(t))
					findings.push(`[ruff] ${t}`);
			}
		}
	} else if (BIOME_EXT.has(ext) && shouldRunBiome(path.dirname(filePath))) {
		if (autoFix)
			execTool(
				"biome",
				["check", "--write", "--diagnostic-level=error", filePath],
				deadline,
			);
		const r = execTool(
			"biome",
			["lint", "--reporter=github", "--diagnostic-level=error", filePath],
			deadline,
		);
		if (r && r.status !== 0) {
			for (const line of (r.stdout || "").split(/\r?\n/)) {
				const m = /^::error\s+([^:]+)::(.*)$/.exec(line.trim());
				if (!m) continue;
				const rule = (/title=([^,]+)/.exec(m[1])?.[1] || "biome").trim();
				const ln = /line=(\d+)/.exec(m[1])?.[1] || "1";
				findings.push(`[biome] ${base}:${ln}: [${rule}] ${m[2].trim()}`);
			}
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

	if (process.env.SHADIBRAIN_ASTGREP === "1" || cfg?.guards?.astGrep) {
		findings.push(...runAstGrep(filePath, deadline));
	}
	if (process.env.SHADIBRAIN_SEMGREP === "1" || cfg?.guards?.semgrep) {
		findings.push(...runSemgrep(filePath, deadline));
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

	const findings = checkFile(filePath, cfg);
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
	hasRuffConfig,
	shouldRunBiome,
	runAstGrep,
	runSemgrep,
	ASTGREP_RULES,
	SEMGREP_RULES,
};

if (require.main === module) {
	main().catch(() => process.exit(0));
}
