const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { gradeDir, signP } = require("../bench/grade");
const { escXml } = require("../bench/run-bench");

test("exact two-sided sign test matches known binomial p-values", () => {
	assert.strictEqual(Number(signP(12, 0).toFixed(6)), 0.000488);
	assert.strictEqual(signP(5, 5), 1);
	assert.strictEqual(signP(0, 0), 1);
});

test("escXml escapes all XML-breaking characters in generated SVGs", () => {
	assert.strictEqual(escXml("<=1,200 & >0"), "&lt;=1,200 &amp; &gt;0");
	const assetsDir = path.join(__dirname, "..", "docs", "assets");
	const svgs = fs.readdirSync(assetsDir).filter((f) => f.endsWith(".svg"));
	assert.ok(svgs.length >= 6);
	for (const f of svgs) {
		const raw = fs.readFileSync(path.join(assetsDir, f), "utf8");
		assert.ok(raw.startsWith("<svg "), `${f} must start with <svg`);
		assert.ok(
			!/<text[^>]*>[^<]*<=/.test(raw),
			`${f} contains unescaped <= inside <text>`,
		);
	}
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

test("telemetry-strip.svg enforces per-column clipPath and non-overlapping text budgets", () => {
	const svg = fs.readFileSync(
		path.join(__dirname, "..", "docs", "assets", "telemetry-strip.svg"),
		"utf8",
	);
	assert.ok(svg.includes('viewBox="0 0 920 120"'), "expected 920px wide strip");
	for (let i = 0; i < 4; i++) {
		assert.ok(
			svg.includes(`id="kpi-col-${i}"`),
			`missing clipPath for column ${i}`,
		);
	}
	const smallTexts = [
		...svg.matchAll(/<text[^>]*font-size="9\.5"[^>]*>([^<]+)<\/text>/g),
	].map((m) =>
		m[1].replace(/&amp;/g, "&").replace(/&gt;/g, ">").replace(/&lt;/g, "<"),
	);
	assert.strictEqual(smallTexts.length, 8);
	for (const label of smallTexts) {
		assert.ok(
			label.length <= 31,
			`telemetry-strip caption too wide (${label.length} chars): ${label}`,
		);
	}
});

test("v1.1 always-loaded token budget stays strictly under 700 tokens standard and 500 minimal", () => {
	const latest = JSON.parse(
		fs.readFileSync(
			path.join(__dirname, "..", "bench", "results", "latest.json"),
			"utf8",
		),
	);
	const cb = latest.tracks.contextBudget;
	assert.ok(
		cb.profiles.shadibrainStandard.estTokens < 700,
		`standard estTokens=${cb.profiles.shadibrainStandard.estTokens} exceeded 700`,
	);
	assert.ok(
		cb.profiles.shadibrainMinimal.estTokens < 500,
		`minimal estTokens=${cb.profiles.shadibrainMinimal.estTokens} exceeded 500`,
	);
	assert.strictEqual(cb.budgetCeiling.standardWithinCeiling, true);
	assert.strictEqual(cb.budgetCeiling.minimalWithinCeiling, true);
});
