const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
	checkFile,
	checkFileAsync,
	resolveBinary,
} = require("../src/guards/lint-gate");
const { PROFILES } = require("../src/core/config");

test("resolveBinary returns null fast for nonexistent binary without throwing", () => {
	const t0 = performance.now();
	const found = resolveBinary("definitely_nonexistent_linter_binary_99999");
	const elapsed = performance.now() - t0;
	assert.equal(found, null);
	assert.ok(elapsed < 100, `expected fast PATH scan, took ${elapsed}ms`);
});

test("checkFileAsync matches checkFile on DLP, noEmDash, and clean files", async () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-lint-async-"));
	try {
		const cfg = structuredClone(PROFILES.standard);
		cfg.presets.noEmDash = true;

		const secretFile = path.join(tmp, "app.js");
		const fakeTok = ["ghp", "_1234567890abcdef1234567890abcdef1234"].join("");
		fs.writeFileSync(
			secretFile,
			`// note \u2014 dash\nconst k = "${fakeTok}";\nmodule.exports = { k };\n`,
			"utf8",
		);

		const syncFindings = checkFile(secretFile, cfg);
		const asyncFindings = await checkFileAsync(secretFile, cfg);
		assert.deepEqual(asyncFindings, syncFindings);
		assert.ok(asyncFindings.some((f) => f.includes("[dlp]")));
		assert.ok(asyncFindings.some((f) => f.includes("[preset:no-em-dash]")));

		const cleanFile = path.join(tmp, "clean.js");
		fs.writeFileSync(
			cleanFile,
			"function add(a, b) { return a + b; }\nmodule.exports = { add };\n",
			"utf8",
		);
		const cleanAsync = await checkFileAsync(cleanFile, cfg);
		assert.deepEqual(cleanAsync, checkFile(cleanFile, cfg));
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});
