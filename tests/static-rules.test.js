const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
	runAstGrep,
	runSemgrep,
	ASTGREP_RULES,
	SEMGREP_RULES,
} = require("../src/guards/lint-gate");

const REPO_ROOT = path.resolve(__dirname, "..");
const ASTGREP_DIR = path.join(REPO_ROOT, "rules", "astgrep");

function hasBinary(name, versionPattern) {
	const r = spawnSync(name, ["--version"], {
		encoding: "utf8",
		timeout: 4000,
		windowsHide: true,
	});
	if (r.error || r.status !== 0) return false;
	if (versionPattern) {
		return versionPattern.test(`${r.stdout || ""}${r.stderr || ""}`);
	}
	return true;
}

const HAS_SG =
	hasBinary("ast-grep", /ast-grep/i) || hasBinary("sg", /ast-grep/i);
const HAS_SEMGREP = hasBinary("semgrep");

describe("ast-grep and semgrep static security/smell rule packs", () => {
	it("ships valid, non-empty ast-grep and semgrep rule files with zero legacy brand strings", () => {
		assert.ok(fs.existsSync(path.join(ASTGREP_DIR, "sgconfig.yml")));
		assert.ok(fs.existsSync(SEMGREP_RULES));

		const astFiles = [
			"javascript-smells.yml",
			"typescript-smells.yml",
			"tsx-smells.yml",
			"python-smells.yml",
		];
		for (const file of astFiles) {
			const full = path.join(ASTGREP_DIR, file);
			assert.ok(fs.existsSync(full), `missing ${file}`);
			const text = fs.readFileSync(full, "utf8");
			assert.match(text, /^id:\s+\S+/m);
			assert.match(text, /^language:\s+\S+/m);
			assert.match(text, /^severity:\s+(warning|error)/m);
			assert.match(text, /^message:\s+/m);
			assert.match(text, /^rule:/m);
			assert.equal(/superbrain/i.test(text), false, `${file} contains legacy brand`);
		}

		const sgYaml = fs.readFileSync(SEMGREP_RULES, "utf8");
		assert.match(sgYaml, /^rules:/m);
		assert.match(sgYaml, /id:\s+shadibrain\.js\.eval-injection/);
		assert.match(sgYaml, /id:\s+shadibrain\.py\.subprocess-shell-true/);
		assert.equal(/superbrain/i.test(sgYaml), false);
	});

	it("maps JS, TS, TSX, and Python extensions to existing rulesets and skips unsupported files", () => {
		for (const ext of [".js", ".ts", ".tsx", ".py"]) {
			assert.ok(ASTGREP_RULES[ext], `missing mapping for ${ext}`);
			assert.ok(fs.existsSync(ASTGREP_RULES[ext]));
		}
		assert.deepEqual(runAstGrep("README.md", Date.now() + 2000), []);
		assert.deepEqual(runSemgrep("README.md", Date.now() + 2000), []);
	});

	it(
		"matches positive fixtures and ignores clean negative fixtures with live ast-grep",
		{ skip: !HAS_SG ? "sg/ast-grep binary not installed on PATH" : false },
		() => {
			const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-astgrep-"));
			try {
				const badJs = path.join(tmp, "bad.js");
				const emptyCatchBody = ["catch (e) ", "{}"].join("");
				fs.writeFileSync(
					badJs,
					`function f(x) {\n  try { return eval(x); } ${emptyCatchBody}\n}\n`,
					"utf8",
				);
				const badJsHits = runAstGrep(badJs, Date.now() + 5000);
				assert.ok(badJsHits.some((h) => h.includes("js-no-eval")), String(badJsHits));
				assert.ok(badJsHits.some((h) => h.includes("js-empty-catch")), String(badJsHits));

				const goodJs = path.join(tmp, "good.js");
				fs.writeFileSync(
					goodJs,
					"function f(x) {\n  try { return JSON.parse(x); } catch (e) { return String(e); }\n}\n",
					"utf8",
				);
				assert.deepEqual(runAstGrep(goodJs, Date.now() + 5000), []);

				const badTs = path.join(tmp, "bad.ts");
				fs.writeFileSync(badTs, "const v = ({} as any);\n", "utf8");
				const badTsHits = runAstGrep(badTs, Date.now() + 5000);
				assert.ok(badTsHits.some((h) => h.includes("ts-no-as-any")), String(badTsHits));

				const badTsx = path.join(tmp, "bad.tsx");
				fs.writeFileSync(
					badTsx,
					'export const C = () => <a href="https://example.com" target="_blank">go</a>;\n',
					"utf8",
				);
				const badTsxHits = runAstGrep(badTsx, Date.now() + 5000);
				assert.ok(
					badTsxHits.some((h) => h.includes("tsx-target-blank-noopener")),
					String(badTsxHits),
				);

				const goodTsx = path.join(tmp, "good.tsx");
				fs.writeFileSync(
					goodTsx,
					'export const C = () => <a href="https://example.com" target="_blank" rel="noopener noreferrer">go</a>;\n',
					"utf8",
				);
				assert.deepEqual(runAstGrep(goodTsx, Date.now() + 5000), []);

				const badPy = path.join(tmp, "bad.py");
				fs.writeFileSync(
					badPy,
					"import subprocess\nsubprocess.run('ls', shell=True)\n",
					"utf8",
				);
				const badPyHits = runAstGrep(badPy, Date.now() + 5000);
				assert.ok(
					badPyHits.some((h) => h.includes("py-subprocess-shell-true")),
					String(badPyHits),
				);

				const goodPy = path.join(tmp, "good.py");
				fs.writeFileSync(
					goodPy,
					"import subprocess\nsubprocess.run(['ls'], shell=False, check=False)\n",
					"utf8",
				);
				assert.deepEqual(runAstGrep(goodPy, Date.now() + 5000), []);
			} finally {
				fs.rmSync(tmp, { recursive: true, force: true });
			}
		},
	);

	it(
		"matches positive security fixtures and ignores clean fixtures with live semgrep",
		{ skip: !HAS_SEMGREP ? "semgrep binary not installed on PATH" : false },
		() => {
			const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-semgrep-"));
			try {
				const badPy = path.join(tmp, "bad_sec.py");
				fs.writeFileSync(
					badPy,
					"import subprocess\nsubprocess.run('echo hi', shell=True)\n",
					"utf8",
				);
				const hits = runSemgrep(badPy, Date.now() + 15000);
				assert.ok(
					hits.some((h) => h.includes("subprocess-shell-true")),
					`expected subprocess-shell-true finding, got: ${JSON.stringify(hits)}`,
				);

				const goodPy = path.join(tmp, "good_sec.py");
				fs.writeFileSync(
					goodPy,
					"import subprocess\nsubprocess.run(['echo', 'hi'], shell=False, check=False)\n",
					"utf8",
				);
				assert.deepEqual(runSemgrep(goodPy, Date.now() + 15000), []);
			} finally {
				fs.rmSync(tmp, { recursive: true, force: true });
			}
		},
	);
});
