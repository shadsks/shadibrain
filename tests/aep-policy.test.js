const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
	parseLatticeYaml,
	parseToolsText,
	validateLattice,
	detectCycles,
	compilePolicy,
	buildPolicy,
} = require("../src/aep/aep-build-policy");

const VALID_LATTICE = `
aep_version: "2.9.0"
dynaep_version: "1.0.0"
lattice_revision: 1
actions:
  root:ping:
    label: ping
    category: system_event
    parents: []
    children:
      - action:write
    agent_permission:
      - claude-code
  action:write:
    label: write
    category: agent_action
    parents:
      - root:ping
    children: []
    agent_permission:
      - claude-code
`;

describe("aep-build-policy compiler, schema validation, and cycle detection", () => {
	it("compiles default lattice.base.yaml and tools.txt into policy.json, lattice.yaml, and .gap", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-aep-build-"));
		try {
			const res = buildPolicy({ outDir: tmp });
			assert.ok(res.toolCount >= 40);
			assert.match(res.sha256, /^[a-f0-9]{64}$/);
			assert.ok(fs.existsSync(res.policyJsonPath));
			assert.ok(fs.existsSync(res.latticeOutPath));
			assert.ok(fs.existsSync(res.gapOutPath));

			const policy = JSON.parse(fs.readFileSync(res.policyJsonPath, "utf8"));
			assert.equal(policy.aepVersion, "2.9.0");
			assert.equal(policy.toolCount, res.toolCount);
			assert.ok(policy.allowedTools.Read);
			assert.ok(policy.allowedTools.Bash);
			assert.ok(policy.allowedTools["mcp__shadibrain-boosters__shadibrain_run"]);
			assert.equal(policy.allowedTools.Read.action, "claude:Read");

			const gap = fs.readFileSync(res.gapOutPath, "utf8");
			assert.ok(gap.includes("action: claude:Read"));
			assert.ok(gap.includes('provenance: "shadibrain"'));
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("deduplicates tools and ignores blank lines and comments", () => {
		const tools = parseToolsText(`
# comment
Read
Write
Read
  # indented comment
Bash
`);
		assert.deepEqual(tools, ["Read", "Write", "Bash"]);
	});

	it("rejects invalid tool names with shell metacharacters or spaces", () => {
		assert.throws(() => parseToolsText("Read\nbad tool\n"), /bad tool name/);
		assert.throws(() => parseToolsText("Bash;rm\n"), /bad tool name/);
		assert.throws(() => parseToolsText(`${"a".repeat(121)}\n`), /bad tool name/);
	});

	it("rejects malformed lattice schema (missing semver, bad revision, invalid category, dangling refs)", () => {
		const base = parseLatticeYaml(VALID_LATTICE);
		assert.equal(validateLattice(base), true);

		assert.throws(
			() => validateLattice({ ...base, aep_version: "bad" }),
			/aep_version/,
		);
		assert.throws(
			() => validateLattice({ ...base, lattice_revision: 0 }),
			/lattice_revision/,
		);
		assert.throws(
			() =>
				validateLattice({
					...base,
					actions: {
						"root:ping": {
							category: "not_a_category",
							parents: [],
							children: [],
							agent_permission: [],
						},
					},
				}),
			/invalid category/,
		);
		assert.throws(
			() =>
				validateLattice({
					...base,
					actions: {
						"root:ping": {
							category: "system_event",
							parents: ["ghost:node"],
							children: [],
							agent_permission: [],
						},
					},
				}),
			/unknown parent/,
		);
	});

	it("detects self-cycles, 2-node cycles, and 3-node cycles in the capability lattice", () => {
		assert.throws(
			() =>
				detectCycles({
					"a:one": { parents: [], children: ["a:one"] },
				}),
			/cycle detected.*a:one -> a:one/,
		);

		assert.throws(
			() =>
				detectCycles({
					"a:one": { parents: [], children: ["a:two"] },
					"a:two": { parents: [], children: ["a:one"] },
				}),
			/cycle detected.*a:one -> a:two -> a:one/,
		);

		const cyclicYaml = `
aep_version: "2.9.0"
lattice_revision: 1
actions:
  a:one:
    category: system_event
    parents: []
    children:
      - a:two
    agent_permission: ["claude-code"]
  a:two:
    category: agent_action
    parents:
      - a:one
    children:
      - a:three
    agent_permission: ["claude-code"]
  a:three:
    category: agent_action
    parents:
      - a:two
    children:
      - a:one
    agent_permission: ["claude-code"]
`;
		assert.throws(() => compilePolicy(cyclicYaml, "Read\n"), /cycle detected/);
	});

	it("produces deterministic sha256 hashes for identical inputs", () => {
		const c1 = compilePolicy(VALID_LATTICE, "Read\nBash\n");
		const c2 = compilePolicy(VALID_LATTICE, "Read\n# comment\nBash\n");
		assert.equal(c1.policyJson.sha256, c2.policyJson.sha256);
	});
});
