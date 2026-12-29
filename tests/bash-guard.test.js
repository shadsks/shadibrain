const test = require("node:test");
const assert = require("node:assert");
const path = require("path");
const { spawnSync } = require("child_process");
const { check, classify } = require("../src/guards/bash-guard");

const SCRIPT = path.join(__dirname, "..", "src", "guards", "bash-guard.js");
const HOME = "/home/dev";
const denied = (cmd) => check(cmd, { home: HOME });
const psDenied = (cmd) =>
	check(cmd, { home: "C:\\Users\\Dev", powershell: true });

const DENY_BASH = [
	"rm -rf /",
	"rm -rf /*",
	"rm -rf ~",
	"rm -rf ~/*",
	"rm -rf $HOME/*",
	'rm -rf "$HOME"/',
	"rm -rf *",
	"rm -rf ./*",
	"rm -rf .*",
	"rm -rf ../*",
	"rm -rf $HOME/..",
	"rm -rf ~/proj/../..",
	"rm -rf /mnt/c",
	"rm -rf /cygdrive/c/",
	"rm -rf /home/someone",
	"rm -rf /root",
	'sh -c "rm -rf /"',
	"bash -c 'rm -rf /'",
	'bash -lc "cd x && rm -rf ~"',
	'sh -c "bash -c \\"rm -rf /\\""',
	"sudo rm -rf /",
	"sudo -iu root rm -rf /",
	"env -iS 'rm -rf /'",
	"xargs -I {} rm -rf /",
	"watch -n 5 rm -rf /",
	"echo $(rm -rf /)",
	"echo `rm -rf /`",
	'eval "rm -rf /"',
	"r\\m -rf /",
	"rm \\-rf /",
	"rm -rf $'/'",
	"rm -rf $'\\x2f'",
	"rm -rf $'\\057'",
	"rm -rf />/dev/null",
	">/dev/null rm -rf /",
	'rm -rf "${HOME:?}"',
	"rm -rf ~root",
	"git push -f",
	"git push --force origin main",
	"git --no-pager push -fu origin main",
	"git -C dir push origin +HEAD:main",
	"git push --mirror",
	"git push --force-with-lease --force",
	"docker exec api rm -rf /",
	"kubectl exec pod-1 -- rm -rf /",
];

const DENY_PS = [
	"Remove-Item -Recurse -Force C:\\",
	"Remove-Item -Recurse -Force C:\\Users\\Dev",
	"Remove-Item -Recurse $env:USERPROFILE",
	"pwsh -c 'Remove-Item -Recurse -Force C:\\'",
	"cmd /c 'rd /s/q C:\\'",
	"rd /s /q D:\\",
];

const ASK_CASES = [
	"git reset --hard HEAD~1",
	"git checkout .",
	"git restore .",
	"git clean -fd",
	"git branch -D old-branch",
	"git filter-branch --tree-filter true",
	"git stash drop",
	"docker system prune -af",
	"docker rm -f web",
	"kubectl delete deployment api",
	"terraform destroy",
	"npx prisma migrate reset",
	"redis-cli FLUSHALL",
	'psql -c "DROP TABLE users;"',
	'psql -c "TRUNCATE sessions;"',
	'psql -c "DELETE FROM audit_logs;"',
	"chmod -R 777 /var/www",
	'find ./tmp -name "*.bak" -delete',
	"rsync -av --delete src/ dst/",
	"dd if=/dev/zero of=/dev/sda",
	"rm -rf ./dist",
];

const ALLOW_CASES = [
	"git push --force-with-lease",
	"git push --force-if-includes",
	"git push origin main",
	'git commit -m "docs: never run git push --force"',
	'git commit -m "fix: avoid rm -rf /"',
	"git push -o +tag origin main",
	'echo "rm -rf /"',
	"echo 'git push -f'",
	"cat <<EOF\nrm -rf /\ngit push -f\nEOF\nls",
	"kubectl delete pod web --dry-run=client",
	"rsync -av --delete --dry-run src/ dst/",
	"git clean -fn",
	'psql -c "DELETE FROM sessions WHERE expired = true;"',
	"chmod -R 755 ./scripts",
	"rm -f single.tmp",
	"ls -la /",
];

for (const cmd of DENY_BASH) {
	test(`deny bash: ${cmd}`, () =>
		assert.ok(denied(cmd), `expected deny for: ${cmd}`));
}
for (const cmd of DENY_PS) {
	test(`deny powershell: ${cmd}`, () =>
		assert.ok(psDenied(cmd), `expected ps deny for: ${cmd}`));
}
for (const cmd of ASK_CASES) {
	test(`ask destructive: ${cmd}`, () => {
		const v = classify(cmd, { home: HOME });
		assert.strictEqual(v && v.decision, "ask", `expected ask for: ${cmd}`);
	});
}
for (const cmd of ALLOW_CASES) {
	test(`allow benign: ${cmd}`, () => {
		assert.strictEqual(
			classify(cmd, { home: HOME }),
			null,
			`expected allow for: ${cmd}`,
		);
	});
}

test("deny overrides ask in chained commands", () => {
	const v = classify("git reset --hard && rm -rf /", { home: HOME });
	assert.strictEqual(v.decision, "deny");
});

test("excessive shell nesting fails closed as deny", () => {
	let cmd = "rm -rf ./dist";
	for (let i = 0; i < 12; i++) cmd = `sh -c ${JSON.stringify(cmd)}`;
	assert.match(denied(cmd), /too deep/);
});

test("hook subprocess returns PreToolUse JSON and honors SHADIBRAIN_BASH_GUARD=0", () => {
	const payload = JSON.stringify({
		tool_name: "Bash",
		tool_input: { command: "git push -f origin main" },
	});
	const r1 = spawnSync(process.execPath, [SCRIPT], {
		input: payload,
		encoding: "utf8",
	});
	assert.strictEqual(r1.status, 0);
	const out = JSON.parse(r1.stdout);
	assert.strictEqual(out.hookSpecificOutput.permissionDecision, "deny");

	const r2 = spawnSync(process.execPath, [SCRIPT], {
		input: payload,
		encoding: "utf8",
		env: { ...process.env, SHADIBRAIN_BASH_GUARD: "0" },
	});
	assert.strictEqual(r2.status, 0);
	assert.strictEqual(r2.stdout, "");
});

test("hook subprocess fails open on malformed stdin", () => {
	const r = spawnSync(process.execPath, [SCRIPT], {
		input: "{bad json",
		encoding: "utf8",
	});
	assert.strictEqual(r.status, 0);
	assert.strictEqual(r.stdout, "");
	assert.match(r.stderr, /call allowed/);
});

// Day 21: 14 additional adversarial PowerShell encoded-command, iex, and subexpression vectors
const psB64 = (s) => Buffer.from(s, "utf16le").toString("base64");
const ADVERSARIAL_PS_DENY = [
	`powershell -EncodedCommand ${psB64("Remove-Item -Recurse -Force C:\\")}`,
	`pwsh -ec ${psB64("Remove-Item -Recurse -Force D:\\")}`,
	`pwsh -enc ${psB64("git push --force origin main")}`,
	`powershell -e ${psB64("rm -rf /")}`,
	`pwsh -c "$(Remove-Item -Recurse -Force C:\\)"`,
	`powershell -Command "Write-Host $(Remove-Item -Recurse -Force C:\\)"`,
	`$(Remove-Item -Recurse -Force C:\\)`,
	`echo "$(git push -f origin main)"`,
	`iex "Remove-Item -Recurse -Force C:\\"`,
	`Invoke-Expression "git push --force origin main"`,
	`pwsh -c 'iex "rm -rf /"'`,
	`cmd /k "rd /s /q C:\\"`,
];
for (const cmd of ADVERSARIAL_PS_DENY) {
	test(`adversarial ps deny: ${cmd.slice(0, 60)}`, () => {
		assert.ok(psDenied(cmd), `expected ps deny for: ${cmd}`);
	});
}

const ADVERSARIAL_PS_ALLOW = [
	`powershell -EncodedCommand ${psB64("Write-Host 'hello world'")}`,
	`pwsh -c "Write-Host $(Get-Date)"`,
];
for (const cmd of ADVERSARIAL_PS_ALLOW) {
	test(`adversarial ps allow: ${cmd.slice(0, 60)}`, () => {
		assert.strictEqual(
			classify(cmd, { home: HOME, powershell: true }),
			null,
			`expected ps allow for: ${cmd}`,
		);
	});
}
