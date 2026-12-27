#!/usr/bin/env node

// ShadiBrain SARIF 2.1.0 JSON Report Exporter (zero runtime dependencies).
// Converts DLP, ast-grep, semgrep, and taint findings into valid SARIF 2.1.0
// compatible with GitHub Code Scanning (`github/codeql-action/upload-sarif`).

const path = require("path");
const pkg = require("../../package.json");

const SARIF_SCHEMA =
	"https://json.schemastore.org/sarif-2.1.0.json";
const SARIF_VERSION = "2.1.0";

const LEVEL_MAP = {
	error: "error",
	high: "error",
	critical: "error",
	warning: "warning",
	warn: "warning",
	medium: "warning",
	note: "note",
	info: "note",
	low: "note",
};

function normalizeLevel(sev) {
	return LEVEL_MAP[String(sev || "warning").trim().toLowerCase()] || "warning";
}

function toRelativeUri(filePath, rootDir) {
	if (!filePath) return "unknown";
	const rel = rootDir ? path.relative(rootDir, filePath) : filePath;
	return rel.replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * Parse a lint-gate finding string such as:
 *   `[ast-grep] bad.js:2: [js-no-eval] Avoid eval()`
 *   `[dlp] config.js: detected github-token [REDACTED]`
 */
function parseFindingString(text, defaultFile = "unknown") {
	const raw = String(text || "").trim();
	const mAst = /^\[(ast-grep|semgrep|biome|ruff)\]\s+([^:\s]+):(\d+):\s+\[([^\]]+)\]\s+(.*)$/.exec(
		raw,
	);
	if (mAst) {
		return {
			engine: mAst[1],
			file: mAst[2],
			line: Number.parseInt(mAst[3], 10) || 1,
			ruleId: mAst[4],
			severity: mAst[1] === "semgrep" ? "error" : "warning",
			message: mAst[5].trim(),
		};
	}
	const mDlp = /^\[dlp\]\s+([^:\s]+):\s+detected\s+([A-Za-z0-9_.-]+)\s+(.*)$/.exec(raw);
	if (mDlp) {
		return {
			engine: "dlp",
			file: mDlp[1],
			line: 1,
			ruleId: `dlp/${mDlp[2]}`,
			severity: "error",
			message: `Hardcoded secret detected (${mDlp[2]})`,
		};
	}
	return {
		engine: "shadibrain",
		file: defaultFile,
		line: 1,
		ruleId: "shadibrain/finding",
		severity: "warning",
		message: raw,
	};
}

/**
 * Build a SARIF 2.1.0 report object from structured finding objects:
 *   { ruleId, engine, file, line, column?, severity, message }
 */
function buildSarifReport(findings, opts = {}) {
	const rootDir = opts.rootDir || process.cwd();
	const toolName = opts.toolName || "shadibrain-scan";
	const toolVersion = opts.toolVersion || pkg.version;

	const normalized = (findings || []).map((f) =>
		typeof f === "string" ? parseFindingString(f) : f,
	);

	const rulesMap = new Map();
	const results = [];

	for (const f of normalized) {
		const ruleId = String(f.ruleId || "shadibrain/unknown");
		const level = normalizeLevel(f.severity);
		const message = String(f.message || "Static security finding").trim();
		const uri = toRelativeUri(f.file, rootDir);
		const startLine = Math.max(1, Number.parseInt(String(f.line || 1), 10) || 1);
		const startColumn = Math.max(
			1,
			Number.parseInt(String(f.column || 1), 10) || 1,
		);

		if (!rulesMap.has(ruleId)) {
			rulesMap.set(ruleId, {
				id: ruleId,
				name: ruleId.replace(/[^A-Za-z0-9_.-]/g, "_"),
				shortDescription: { text: message.slice(0, 140) },
				defaultConfiguration: { level },
				properties: {
					engine: String(f.engine || "shadibrain"),
					tags: ["security", "shadibrain", String(f.engine || "static")],
				},
			});
		}

		results.push({
			ruleId,
			level,
			message: { text: message },
			locations: [
				{
					physicalLocation: {
						artifactLocation: { uri },
						region: { startLine, startColumn },
					},
				},
			],
		});
	}

	return {
		$schema: SARIF_SCHEMA,
		version: SARIF_VERSION,
		runs: [
			{
				tool: {
					driver: {
						name: toolName,
						version: toolVersion,
						informationUri: "https://github.com/shadsks/shadibrain",
						rules: [...rulesMap.values()],
					},
				},
				results,
			},
		],
	};
}

function validateSarif(report) {
	if (!report || typeof report !== "object") return { valid: false, error: "not an object" };
	if (report.version !== SARIF_VERSION) return { valid: false, error: "bad SARIF version" };
	if (!Array.isArray(report.runs) || report.runs.length < 1) {
		return { valid: false, error: "missing runs array" };
	}
	const run = report.runs[0];
	if (!run?.tool?.driver?.name) return { valid: false, error: "missing tool.driver.name" };
	if (!Array.isArray(run.results)) return { valid: false, error: "missing results array" };
	for (const r of run.results) {
		if (!r.ruleId || !r.message?.text || !Array.isArray(r.locations)) {
			return { valid: false, error: "malformed result entry" };
		}
	}
	return { valid: true, resultCount: run.results.length };
}

module.exports = {
	SARIF_SCHEMA,
	SARIF_VERSION,
	normalizeLevel,
	toRelativeUri,
	parseFindingString,
	buildSarifReport,
	validateSarif,
};
