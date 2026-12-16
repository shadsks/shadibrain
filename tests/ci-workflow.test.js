// Regression guard for .github/workflows/*.yml: GitHub rejects a workflow whose
// YAML does not parse, and reports it as a failed run with zero jobs. The most
// common cause is a plain (unquoted) `run:` scalar containing ": " or " #".
// Zero-dependency check, so it runs in every CI matrix leg.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const WF_DIR = path.resolve(__dirname, "..", ".github", "workflows");

function plainScalarProblems(text) {
	const problems = [];
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	lines.forEach((line, i) => {
		const m = /^\s*(?:-\s+)?[\w-]+:\s+(.*)$/.exec(line);
		if (!m) return;
		const value = m[1];
		// Quoted, block, flow, alias, and anchor scalars are not plain scalars.
		if (/^["'|>[{&*!]/.test(value)) return;
		if (/:\s/.test(value)) {
			problems.push(
				`line ${i + 1}: plain scalar contains ": " (${value.slice(0, 60)})`,
			);
		}
		if (/\s#/.test(value) && !/^\$\{\{/.test(value)) {
			problems.push(
				`line ${i + 1}: plain scalar contains " #" (comment truncation)`,
			);
		}
	});
	return problems;
}

test("detector flags the inline node -e pattern that broke v1.1.0 CI", () => {
	const bad =
		"      - name: x\n        run: node -e \"throw new Error('failed: '+e)\"\n";
	assert.equal(plainScalarProblems(bad).length, 1);
	const good =
		"      - name: x\n        run: node scripts/ci-precommit-smoke.js\n";
	assert.deepEqual(plainScalarProblems(good), []);
});

test("every workflow file is free of YAML plain-scalar parse hazards", () => {
	const files = fs.readdirSync(WF_DIR).filter((f) => /\.ya?ml$/.test(f));
	assert.ok(files.length >= 1, "no workflow files found");
	for (const f of files) {
		const text = fs.readFileSync(path.join(WF_DIR, f), "utf8");
		assert.deepEqual(plainScalarProblems(text), [], `${f} has YAML hazards`);
		assert.doesNotMatch(text, /\t/, `${f} contains tab characters`);
	}
});

test("CI workflow references only scripts that exist in the repo", () => {
	const text = fs.readFileSync(path.join(WF_DIR, "ci.yml"), "utf8");
	const refs = [
		...text.matchAll(/\bnode\s+((?:scripts|bench|bin)\/[\w./-]+\.js)/g),
	].map((m) => m[1]);
	assert.ok(refs.length >= 3, `expected script refs, got ${refs.length}`);
	for (const rel of refs) {
		assert.ok(
			fs.existsSync(path.resolve(__dirname, "..", rel)),
			`${rel} missing`,
		);
	}
});
