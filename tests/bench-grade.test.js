const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { gradeDir, signP } = require("../bench/grade");

test("exact two-sided sign test matches known binomial p-values", () => {
	assert.strictEqual(Number(signP(12, 0).toFixed(6)), 0.000488);
	assert.strictEqual(signP(5, 5), 1);
	assert.strictEqual(signP(0, 0), 1);
});

test("blind grader scores fx-good over fx-bad deterministically with fixed seed", () => {
	const cases = JSON.parse(
		fs.readFileSync(path.join(__dirname, "..", "bench", "cases.json"), "utf8"),
	);
	const dir = path.join(__dirname, "..", "bench", "fixtures");
	const r1 = gradeDir(dir, cases, 424242);
	const r2 = gradeDir(dir, cases, 424242);
	assert.deepStrictEqual(r1, r2);
	const goodKey = r1.labels.X === "fx-good" ? "X" : "Y";
	assert.strictEqual(r1.wins[goodKey], 12);
	assert.strictEqual(r1.significant, true);
});
