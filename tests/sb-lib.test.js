// Comprehensive edge-case tests for src/core/lib.js (redact, detectSecrets,
// cleanName, projectName, atomicWrite, withLock).
// Synthetic test tokens are assembled from parts so no literal matches a real secret.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
	redact,
	detectSecrets,
	cleanName,
	projectName,
	atomicWrite,
	withLock,
	dateOf,
} = require("../src/core/lib");

const rep = (n, c = "a") => c.repeat(n);
const pemOpen = ["-----BEGIN", "RSA", "PRIVATE", "KEY-----"].join(" ");
const pemClose = ["-----END", "RSA", "PRIVATE", "KEY-----"].join(" ");

const SECRET_CASES = {
	"private key block": `${pemOpen}\n${rep(30, "M")}\n${pemClose}`,
	jwt: `eyJ${rep(12)}.${rep(12, "b")}.${rep(12, "c")}`,
	"sk key": `sk-${rep(30)}`,
	"github token": `ghp_${rep(30)}`,
	"github fine-grained token": `github_pat_${rep(30)}`,
	"mem0 key": `m0-${rep(30)}`,
	"stripe live key": `sk_live_${rep(20)}`,
	"stripe restricted test key": `rk_test_${rep(20)}`,
	"aws access key": `AKIA${rep(16, "A")}`,
	"aws temporary key": `ASIA${rep(16, "B")}`,
	"slack token": `xoxb-${rep(12, "1")}-${rep(12)}`,
	"google api key": `AIza${rep(35)}`,
	"google oauth token": `ya29.${rep(30)}`,
	"npm token": `npm_${rep(36)}`,
	"huggingface token": `hf_${rep(34)}`,
	"gitlab token": `glpat-${rep(22)}`,
	bearer: `Bearer ${rep(30)}`,
};

const secretBody = (v) =>
	v.startsWith("Bearer ")
		? v.slice(7)
		: v
				.replace(/^-----BEGIN[^\n]*\n/, "")
				.split("\n")[0]
				.slice(-14);

for (const [name, secret] of Object.entries(SECRET_CASES)) {
	test(`redact strips ${name} and detectSecrets flags it`, () => {
		const out = redact(`before ${secret} after`);
		assert.equal(out.includes(secretBody(secret)), false, `${name} leaked`);
		assert.match(out, /\[REDACTED\]/);
		assert.match(out, /^before /);
		assert.ok(detectSecrets(secret).length >= 1, `${name} not detected`);
	});
}

test("redacts password in URL while keeping user, host, and path", () => {
	const out = redact(`postgres://admin:${rep(10, "p")}@db.local:5432/app`);
	assert.equal(out, "postgres://admin:[REDACTED]@db.local:5432/app");
});

test("redacts password= and token: assignments while preserving key names", () => {
	const out = redact(`password=${rep(10, "q")} and token: ${rep(12, "r")}`);
	assert.equal(out, "password=[REDACTED] and token: [REDACTED]");
});

const SYNTH_VAL = `q${rep(9, "z")}7`;
for (const keyName of [
	"DB_PASSWORD",
	"CLIENT_SECRET",
	"AWS_SECRET_ACCESS_KEY",
	"my-api-token",
	"GPG_PASSPHRASE",
	"SSH_PRIVATE_KEY",
	"private-key",
	"passphrase",
]) {
	test(`redacts prefixed secret assignment ${keyName}=`, () => {
		const out = redact(`${keyName}=${SYNTH_VAL} next`);
		assert.equal(out, `${keyName}=[REDACTED] next`);
	});
}

test("generic-secret-assign prefix is bounded: 100 KB hyphen run finishes in linear time", () => {
	const text = `${"-".repeat(100000)}${"a-".repeat(2000)}x`;
	const t0 = process.hrtime.bigint();
	redact(text);
	const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
	assert.ok(elapsedMs < 1000, `redact took ${elapsedMs.toFixed(1)} ms (>1s)`);
});

test("redacts personal emails while keeping allowlisted placeholder and attribution domains", () => {
	assert.equal(redact("mail jane.doe+x@corp.io now"), "mail [REDACTED] now");
	const keep =
		"Co-Authored-By: Claude <noreply@anthropic.com>, a@example.com, b@example.org, dev@users.noreply.github.com";
	assert.equal(redact(keep), keep);
	assert.deepEqual(detectSecrets("mail jane.doe+x@corp.io now"), []);
	assert.equal(
		detectSecrets("mail jane.doe+x@corp.io now", { includeEmail: true })[0].id,
		"personal-email",
	);
	assert.deepEqual(
		detectSecrets("contact a@example.com", { includeEmail: true }),
		[],
	);
});

test("keeps normal prose, short IDs, env references, and plain URLs intact", () => {
	const text =
		"Edit lib.js, see https://example.com/a/b?x=1, task T30, sk-short, m0-short, hf_x, token=process.env.API_KEY.";
	assert.equal(redact(text), text);
	assert.deepEqual(detectSecrets(text), []);
});

test("cleanName, dateOf, projectName, atomicWrite, and withLock edge cases", (t) => {
	assert.equal(cleanName("a/b:c*d?e"), "a_b_c_d_e");
	assert.equal(cleanName("..."), "root");
	assert.equal(cleanName(""), "root");
	assert.match(dateOf(new Date(2026, 11, 14)), /^2026-12-14$/);

	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-lib-"));
	t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

	const repo = path.join(tmp, "demo-repo");
	const nested = path.join(repo, "packages", "core");
	fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
	fs.mkdirSync(nested, { recursive: true });
	assert.equal(projectName(nested), "demo-repo");

	const target = path.join(tmp, "nested", "state.json");
	atomicWrite(target, '{"ok":true}\n');
	assert.equal(fs.readFileSync(target, "utf8"), '{"ok":true}\n');

	// Stale lockfile recovery: an aged .lock is cleared automatically.
	const lockFile = `${target}.lock`;
	fs.writeFileSync(lockFile, "");
	const oldTime = new Date(Date.now() - 15000);
	fs.utimesSync(lockFile, oldTime, oldTime);
	const res = withLock(target, () => {
		assert.equal(fs.existsSync(lockFile), true);
		return 42;
	});
	assert.equal(res, 42);
	assert.equal(fs.existsSync(lockFile), false);
});
