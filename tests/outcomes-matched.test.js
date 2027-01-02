const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const root = __dirname.endsWith("tests") ? "../scripts/" : "./";
const cli = require.resolve(root + "outcomes.js");
const { aggregateOutcomes, computeEvidenceMetrics, sanitizeOutcomeRecord } = require(root + "outcomes-records");
const base = { route: "build", provider: "cc", model: "a", verifiedSuccess: true,
	costUsd: 0.2, tokens: 1000, durationMs: 5000, reviewFindings: 0 };
function measure(change = {}, last = {}) {
	const rows = Array.from({ length: 5 }, (_, i) =>
		sanitizeOutcomeRecord({ ...base, ...change, ...(i === 4 ? last : {}) }));
	return computeEvidenceMetrics(Object.values(aggregateOutcomes(rows))[0], 5, null);
}
test("failed attempts count toward measured cost per verified success", () => {
	assert.equal(measure({}, { verifiedSuccess: false }).costPerVerifiedSuccessUsd, 0.25);
	assert.equal(measure({ verifiedSuccess: false }).costPerVerifiedSuccessUsd, null);
	assert.equal(measure({}, { costUsd: null }).costPerVerifiedSuccessUsd, null);
	assert.equal(measure({}, { costUsd: null }).costCoverage, 0.8);
	assert.throws(() => measure({ verifiedSuccess: undefined }));
	assert.throws(() => measure({ reviewFindings: -1 }));
});
for (const change of [{ costUsd: null }, { costUsd: 1 }, { tokens: 90000 },
	{ durationMs: 90000 }, { reworkCount: 1 }, { reviewFindings: 1 }, { verifiedSuccess: false }]) {
	test("matched " + JSON.stringify(change), () => {
		const control = measure(), variant = measure(change);
		console.log({ change, control: control.score, variant: variant.score });
		assert.ok(control.score > variant.score);
	});
}
test("explicit provider restricts advice even when unavailable", t => {
	const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "matched-"));
	t.after(() => fs.rmSync(dir, { recursive: true }));
	const file = path.join(dir, "fixture.json");
	const chain = [{ provider: "cc", model: "a" }, { provider: "other", model: "b" }];
	fs.writeFileSync(file, JSON.stringify({ routes: { build: { chain } } }));
	const run = (...args) => JSON.parse(execFileSync(process.execPath, [cli, "advise", "--matrix", file,
		"--route", "build", "--no-health", "--no-outcomes", "--provider", "other", "--json", ...args]));
	assert.equal(run().recommended.provider, "other");
	assert.equal(run("--unavailable", "other").recommended, null);
});

test("CLI persists counts and ranks matched candidates through the legacy log", t => {
	const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "ranking-"));
	t.after(() => fs.rmSync(dir, { recursive: true }));
	const matrix = path.join(dir, "fixture.json");
	const log = path.join(dir, "fixture.jsonl");
	const chain = [{ provider: "cc", model: "a" }, { provider: "other", model: "b" }];
	fs.writeFileSync(matrix, JSON.stringify({ routes: { build: { chain } } }));
	const run = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args, "--matrix", matrix,
		"--route", "build", "--outcomes", log, "--json"]));
	for (const { provider, model } of chain) {
		const findings = model === "a" ? 2 : 0;
		const row = run("record", "--provider", provider, "--model", model, "--verified-success",
			"--review-findings", String(findings), "--cost-usd", "0.2", "--tokens-in", "20", "--tokens-out", "30");
		assert.equal(row.reviewFindings, findings);
	}
	const advice = run("advise", "--no-health", "--min-evidence", "1");
	assert.equal(advice.recommended.model, "b");
	assert.equal(advice.recommended.evidence.avgTokens, 50);
	assert.equal(advice.ranked[1].evidence.avgReviewFindings, 2);
	assert.equal(run("advise", "--no-health", "--min-evidence", "1", "--provider", "cc").recommended.model, "a");
});
