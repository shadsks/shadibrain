const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
	buildSarifReport,
	validateSarif,
	parseFindingString,
	SARIF_VERSION,
} = require("../src/guards/sarif-reporter");
const { scanTarget } = require("../src/guards/scan");

const CLI_BIN = path.join(__dirname, "..", "bin", "shadibrain.js");

describe("SARIF reporter and shadibrain scan CLI contract", () => {
	it("builds and validates SARIF 2.1.0 reports from structured and string findings", () => {
		const parsed = parseFindingString(
			"[ast-grep] bad.js:4: [js-no-eval] Avoid eval()",
		);
		assert.equal(parsed.engine, "ast-grep");
		assert.equal(parsed.line, 4);
		assert.equal(parsed.ruleId, "js-no-eval");

		const sarif = buildSarifReport(
			[
				parsed,
				{
					engine: "dlp",
					ruleId: "dlp/github-token",
					file: path.join(process.cwd(), "src", "app.js"),
					line: 12,
					severity: "error",
					message: "Hardcoded secret detected (github-token)",
				},
			],
			{ rootDir: process.cwd() },
		);

		assert.equal(sarif.version, SARIF_VERSION);
		assert.equal(validateSarif(sarif).valid, true);
		assert.equal(sarif.runs[0].tool.driver.rules.length, 2);
		assert.equal(sarif.runs[0].results.length, 2);
		assert.equal(
			sarif.runs[0].results[1].locations[0].physicalLocation.artifactLocation.uri,
			"src/app.js",
		);
	});

	it("returns exit 0 on clean directory and exit 1 with valid SARIF on secret/taint findings", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-scan-"));
		const cleanDir = path.join(tmp, "clean");
		const dirtyDir = path.join(tmp, "dirty");
		const sarifOut = path.join(tmp, "report.sarif");
		fs.mkdirSync(cleanDir, { recursive: true });
		fs.mkdirSync(dirtyDir, { recursive: true });

		try {
			fs.writeFileSync(
				path.join(cleanDir, "safe.js"),
				"export function add(a, b) { return a + b; }\n",
				"utf8",
			);
			const cleanRun = spawnSync(
				process.execPath,
				[CLI_BIN, "scan", cleanDir, "--no-astgrep", "--format", "json"],
				{ encoding: "utf8" },
			);
			assert.equal(cleanRun.status, 0, cleanRun.stderr);
			const cleanJson = JSON.parse(cleanRun.stdout);
			assert.equal(cleanJson.ok, true);
			assert.equal(cleanJson.findingCount, 0);

			const fakeTok = ["ghp", "_1234567890abcdef1234567890abcdef1234"].join("");
			fs.writeFileSync(
				path.join(dirtyDir, "vuln.js"),
				`const TOKEN = "${fakeTok}";\nconst tlsOpts = { rejectUnauthorized: false };\n`,
				"utf8",
			);

			const dirtyRun = spawnSync(
				process.execPath,
				[CLI_BIN, "scan", dirtyDir, "--no-astgrep", "--format", "sarif", "--out", sarifOut],
				{ encoding: "utf8" },
			);
			assert.equal(dirtyRun.status, 1);
			assert.ok(fs.existsSync(sarifOut));

			const sarif = JSON.parse(fs.readFileSync(sarifOut, "utf8"));
			assert.equal(validateSarif(sarif).valid, true);
			const ruleIds = sarif.runs[0].results.map((r) => r.ruleId);
			assert.ok(ruleIds.some((id) => id.startsWith("dlp/")), String(ruleIds));
			assert.ok(ruleIds.includes("taint/js-tls-disabled"), String(ruleIds));
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("returns exit 2 when scan target does not exist", () => {
		const missing = spawnSync(
			process.execPath,
			[CLI_BIN, "scan", path.join(os.tmpdir(), "nonexistent-sb-dir-99999")],
			{ encoding: "utf8" },
		);
		assert.equal(missing.status, 2);
		assert.match(missing.stderr, /does not exist/);
	});

	it("passes clean self-check on shadibrain's own src/ directory (--no-astgrep)", () => {
		const res = scanTarget(path.join(__dirname, "..", "src"), {
			astGrep: false,
			semgrep: false,
		});
		assert.equal(res.ok, true, JSON.stringify(res.findings, null, 2));
		assert.equal(res.errorCount, 0);
	});
});
