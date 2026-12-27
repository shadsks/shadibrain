#!/usr/bin/env node

// ShadiBrain Unified Static Security Scanner (`shadibrain scan`).
// Runs zero-dep DLP secret scanning + source-to-sink taint heuristics + optional
// ast-grep and semgrep rule packs across a target file or directory.
//
// Exit codes:
//   0 = clean (zero error-level findings, or --warn-only)
//   1 = error-level security findings detected
//   2 = CLI usage error
//
// Usage:
//   shadibrain scan [targetDirOrFile] [--format text|json|sarif] [--out FILE]
//                   [--no-astgrep] [--semgrep] [--fail-on error|warning]

const fs = require("fs");
const path = require("path");

const { detectSecrets } = require("../core/lib");
const { runAstGrep, runSemgrep } = require("./lint-gate");
const { buildSarifReport, parseFindingString } = require("./sarif-reporter");

const SKIP_DIRS = new Set([
	"node_modules",
	".git",
	"dist",
	"build",
	".next",
	"coverage",
	"__pycache__",
	".venv",
	"venv",
]);

const SCAN_EXTS = new Set([
	".js",
	".mjs",
	".cjs",
	".ts",
	".mts",
	".cts",
	".tsx",
	".jsx",
	".py",
	".sh",
	".ps1",
	".yml",
	".yaml",
	".json",
	".env",
]);

const MAX_FILE_BYTES = 512 * 1024;

const TAINT_PATTERNS = [
	{
		id: "taint/js-eval-input",
		exts: new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"]),
		re: /\beval\s*\(\s*(?:req\.|request\.|process\.argv|input|user|params|query|body)/,
		severity: "error",
		message: "Potential untrusted input passed to eval().",
	},
	{
		id: "taint/py-subprocess-shell",
		exts: new Set([".py"]),
		re: /\bsubprocess\.(?:run|Popen|call|check_output)\s*\([^)]*shell\s*=\s*True/,
		severity: "error",
		message: "subprocess call with shell=True risks OS command injection.",
	},
	{
		id: "taint/js-tls-disabled",
		exts: new Set([".js", ".mjs", ".cjs", ".ts", ".tsx"]),
		re: /rejectUnauthorized\s*:\s*false/,
		severity: "error",
		message: "TLS certificate verification disabled via rejectUnauthorized flag.",
	},
];

function collectFiles(targetPath) {
	const resolved = path.resolve(targetPath);
	if (!fs.existsSync(resolved)) {
		throw new Error(`scan target does not exist: ${targetPath}`);
	}
	const stat = fs.statSync(resolved);
	if (stat.isFile()) return [resolved];

	const files = [];
	const walk = (dir) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			if (entry.isDirectory()) {
				if (SKIP_DIRS.has(entry.name)) continue;
				walk(path.join(dir, entry.name));
			} else if (entry.isFile()) {
				const ext = path.extname(entry.name).toLowerCase();
				if (SCAN_EXTS.has(ext) || entry.name === ".env") {
					files.push(path.join(dir, entry.name));
				}
			}
		}
	};
	walk(resolved);
	files.sort();
	return files;
}

function scanFile(filePath, opts = {}) {
	const findings = [];
	let stat;
	try {
		stat = fs.statSync(filePath);
	} catch {
		return findings;
	}
	if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return findings;

	let text = "";
	try {
		text = fs.readFileSync(filePath, "utf8");
	} catch {
		return findings;
	}

	const normPath = filePath.replace(/\\/g, "/");
	const ext = path.extname(filePath).toLowerCase();
	const isTestOrFixture =
		/(?:^|\/)(?:tests?|fixtures?|bench\/fixtures)(?:\/|$)/i.test(normPath);

	// 1. DLP secret scan line-by-line (exact line numbers; skip synthetic test fixtures unless requested)
	if (!isTestOrFixture || opts.includeTests) {
		const lines = text.split(/\r?\n/);
		for (let i = 0; i < lines.length; i += 1) {
			const ln = lines[i];
			if (/shadibrain-allow:/i.test(ln)) continue;
			const secrets = detectSecrets(ln);
			for (const s of secrets) {
				const id = s.id || s.name || "secret";
				// Avoid false positives on function calls like `const token = resolveToken()`
				if (
					id === "generic-secret-assign" &&
					!/[=:]\s*["'][^"'\s]{8,}["']/.test(ln)
				) {
					continue;
				}
				findings.push({
					engine: "dlp",
					ruleId: `dlp/${id}`,
					file: filePath,
					line: i + 1,
					severity: "error",
					message: `Hardcoded secret detected (${id})`,
				});
			}
		}
	}

	// 2. Zero-dep taint heuristics (skip test/rule files unless requested)
	const isRuleFile = /(?:^|\/)rules(?:\/|$)/i.test(normPath);
	if ((!isTestOrFixture && !isRuleFile) || opts.includeTests) {
		const lines = text.split(/\r?\n/);
		for (const tp of TAINT_PATTERNS) {
			if (!tp.exts.has(ext)) continue;
			for (let i = 0; i < lines.length; i += 1) {
				if (tp.re.test(lines[i])) {
					findings.push({
						engine: "taint",
						ruleId: tp.id,
						file: filePath,
						line: i + 1,
						severity: tp.severity,
						message: tp.message,
					});
				}
			}
		}
	}

	// 3. Optional ast-grep scan
	if (opts.astGrep !== false && !isTestOrFixture && !isRuleFile) {
		const deadline = Date.now() + 4000;
		for (const raw of runAstGrep(filePath, deadline)) {
			const parsed = parseFindingString(raw, filePath);
			findings.push({ ...parsed, file: filePath });
		}
	}

	// 4. Optional semgrep scan (opt-in due to startup time)
	if (opts.semgrep === true && !isTestOrFixture && !isRuleFile) {
		const deadline = Date.now() + 12000;
		for (const raw of runSemgrep(filePath, deadline)) {
			const parsed = parseFindingString(raw, filePath);
			findings.push({ ...parsed, file: filePath });
		}
	}

	return findings;
}

function scanTarget(targetPath, opts = {}) {
	const rootDir = path.resolve(targetPath || process.cwd());
	const files = collectFiles(rootDir);
	const findings = [];

	for (const f of files) {
		findings.push(...scanFile(f, opts));
	}

	const errorCount = findings.filter((f) => f.severity === "error").length;
	const warningCount = findings.filter((f) => f.severity === "warning").length;
	const failOn = String(opts.failOn || "error").toLowerCase();
	const failed =
		failOn === "warning"
			? errorCount + warningCount > 0
			: errorCount > 0;

	return {
		ok: !failed,
		rootDir,
		filesScanned: files.length,
		findingCount: findings.length,
		errorCount,
		warningCount,
		findings,
	};
}

function formatTextReport(res) {
	if (!res.findingCount) {
		return `shadibrain scan: OK (${res.filesScanned} files scanned, 0 findings)\n`;
	}
	const lines = [
		`shadibrain scan: ${res.findingCount} finding(s) (${res.errorCount} error, ${res.warningCount} warning) across ${res.filesScanned} files`,
	];
	for (const f of res.findings) {
		const rel = path.relative(res.rootDir, f.file).replace(/\\/g, "/") || path.basename(f.file);
		lines.push(`  [${f.severity.toUpperCase()}] [${f.engine}:${f.ruleId}] ${rel}:${f.line} - ${f.message}`);
	}
	return `${lines.join("\n")}\n`;
}

function main(argv = process.argv.slice(2)) {
	let target = process.cwd();
	let format = "text";
	let outFile = "";
	let astGrep = true;
	let semgrep = false;
	let includeTests = false;
	let failOn = "error";

	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === "--format" && argv[i + 1]) format = argv[++i];
		else if (a === "--out" && argv[i + 1]) outFile = argv[++i];
		else if (a === "--fail-on" && argv[i + 1]) failOn = argv[++i];
		else if (a === "--no-astgrep") astGrep = false;
		else if (a === "--semgrep") semgrep = true;
		else if (a === "--include-tests") includeTests = true;
		else if (a === "--json") format = "json";
		else if (a === "--sarif") format = "sarif";
		else if (!a.startsWith("-")) target = a;
	}

	const res = scanTarget(target, { astGrep, semgrep, includeTests, failOn });
	let output = "";
	if (format === "sarif") {
		output = `${JSON.stringify(buildSarifReport(res.findings, { rootDir: res.rootDir }), null, 2)}\n`;
	} else if (format === "json") {
		output = `${JSON.stringify(res, null, 2)}\n`;
	} else {
		output = formatTextReport(res);
	}

	if (outFile) {
		fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
		fs.writeFileSync(outFile, output, "utf8");
	} else {
		process.stdout.write(output);
	}

	if (!res.ok) process.exitCode = 1;
	return res;
}

module.exports = {
	collectFiles,
	scanFile,
	scanTarget,
	formatTextReport,
	main,
};

if (require.main === module) {
	try {
		main();
	} catch (err) {
		process.stderr.write(`shadibrain scan: ${err.message}\n`);
		process.exit(2);
	}
}
