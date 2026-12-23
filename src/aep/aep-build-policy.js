#!/usr/bin/env node
"use strict";

// ShadiBrain AEP Policy Lattice Compiler (zero runtime dependencies).
// Compiles lattice.base.yaml + tools.txt into:
//   - <outDir>/policy.json        (fast O(1) runtime lookup table for aep-admit.js)
//   - <outDir>/lattice.yaml       (merged AEP 2.9 YAML lattice)
//   - <outDir>/caw-claude-code.gap (AEP hub grant manifest)
//
// Enforces schema validation and directed-graph cycle detection before writing output.
// Usage: node src/aep/aep-build-policy.js <outDir> [--lattice FILE] [--tools FILE]

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const AGENT = "claude-code";
const PREFIX = "claude:";
const TOOL_RE = /^[A-Za-z0-9_.-]{1,120}$/;
const ACTION_RE = /^[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+$/;
const VALID_CATEGORIES = new Set([
	"system_event",
	"agent_action",
	"external_event",
	"policy_guard",
]);

function parseScalar(raw) {
	const s = raw.trim();
	if (s === "[]") return [];
	if (s === "{}") return {};
	if (s === "true") return true;
	if (s === "false") return false;
	if (s === "null" || s === "~") return null;
	if (/^-?\d+$/.test(s)) return Number.parseInt(s, 10);
	if (
		(s.startsWith('"') && s.endsWith('"')) ||
		(s.startsWith("'") && s.endsWith("'"))
	) {
		return s.slice(1, -1);
	}
	if (s.startsWith("[") && s.endsWith("]")) {
		const inner = s.slice(1, -1).trim();
		if (!inner) return [];
		return inner.split(",").map((item) => parseScalar(item));
	}
	return s;
}

/**
 * Minimal zero-dep YAML parser tailored to AEP lattice files (top-level scalars,
 * `actions:` mapping, per-action scalar/list attributes, `#` comments).
 */
function parseLatticeYaml(yamlText) {
	if (typeof yamlText !== "string" || !yamlText.trim()) {
		throw new Error("lattice YAML is empty");
	}
	const root = {};
	let inActions = false;
	let currentAction = null;
	let currentListKey = null;

	const lines = yamlText.split(/\r?\n/);
	for (let idx = 0; idx < lines.length; idx += 1) {
		const raw = lines[idx];
		const trimmed = raw.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;

		const indent = raw.length - raw.trimStart().length;

		if (indent === 0) {
			currentAction = null;
			currentListKey = null;
			const colon = trimmed.indexOf(":");
			if (colon < 1) {
				throw new Error(`lattice YAML syntax error at line ${idx + 1}: ${trimmed}`);
			}
			const key = trimmed.slice(0, colon).trim();
			const rest = trimmed.slice(colon + 1).trim();
			if (key === "actions") {
				inActions = true;
				root.actions = {};
			} else {
				inActions = false;
				root[key] = parseScalar(rest);
			}
			continue;
		}

		if (!inActions) {
			throw new Error(`unexpected indentation outside actions at line ${idx + 1}`);
		}

		if (indent === 2) {
			currentListKey = null;
			if (!trimmed.endsWith(":")) {
				throw new Error(`expected action header ending with ':' at line ${idx + 1}`);
			}
			const actionId = trimmed.slice(0, -1).trim();
			if (!actionId) {
				throw new Error(`empty action id at line ${idx + 1}`);
			}
			if (Object.prototype.hasOwnProperty.call(root.actions, actionId)) {
				throw new Error(`duplicate action id '${actionId}' at line ${idx + 1}`);
			}
			currentAction = {};
			root.actions[actionId] = currentAction;
			continue;
		}

		if (indent === 4 && currentAction) {
			const colon = trimmed.indexOf(":");
			if (colon < 1) {
				throw new Error(`expected key: value at line ${idx + 1}: ${trimmed}`);
			}
			const key = trimmed.slice(0, colon).trim();
			const rest = trimmed.slice(colon + 1).trim();
			if (rest === "") {
				currentAction[key] = [];
				currentListKey = key;
			} else {
				currentAction[key] = parseScalar(rest);
				currentListKey = null;
			}
			continue;
		}

		if (indent >= 6 && currentAction && currentListKey && trimmed.startsWith("- ")) {
			const val = parseScalar(trimmed.slice(2));
			currentAction[currentListKey].push(val);
			continue;
		}

		throw new Error(`unsupported YAML structure at line ${idx + 1}: ${trimmed}`);
	}

	return root;
}

function readTools(filePath) {
	const text = fs.readFileSync(filePath, "utf8");
	return parseToolsText(text);
}

function parseToolsText(text) {
	const seen = new Set();
	const lines = String(text || "").split(/\r?\n/);
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i].trim();
		if (!line || line.startsWith("#")) continue;
		if (!TOOL_RE.test(line)) {
			throw new Error(`bad tool name in tools.txt (line ${i + 1}): ${line}`);
		}
		seen.add(line);
	}
	return [...seen];
}

function validateLattice(lattice) {
	if (!lattice || typeof lattice !== "object") {
		throw new Error("lattice must be an object");
	}
	if (typeof lattice.aep_version !== "string" || !/^\d+\.\d+\.\d+/.test(lattice.aep_version)) {
		throw new Error("lattice missing valid semver 'aep_version'");
	}
	if (!Number.isInteger(lattice.lattice_revision) || lattice.lattice_revision < 1) {
		throw new Error("lattice 'lattice_revision' must be a positive integer");
	}
	if (!lattice.actions || typeof lattice.actions !== "object" || Array.isArray(lattice.actions)) {
		throw new Error("lattice missing 'actions' map");
	}
	const actionIds = Object.keys(lattice.actions);
	if (actionIds.length === 0) {
		throw new Error("lattice 'actions' map cannot be empty");
	}

	for (const id of actionIds) {
		if (!ACTION_RE.test(id)) {
			throw new Error(`invalid action id '${id}' (expected namespace:name)`);
		}
		const spec = lattice.actions[id];
		if (!spec || typeof spec !== "object") {
			throw new Error(`action '${id}' must be an object`);
		}
		if (!VALID_CATEGORIES.has(spec.category)) {
			throw new Error(`action '${id}' has invalid category '${spec.category}'`);
		}
		for (const listField of ["parents", "children", "agent_permission"]) {
			if (!Array.isArray(spec[listField])) {
				throw new Error(`action '${id}' field '${listField}' must be an array`);
			}
		}
		for (const p of spec.parents) {
			if (!Object.prototype.hasOwnProperty.call(lattice.actions, p)) {
				throw new Error(`action '${id}' references unknown parent '${p}'`);
			}
		}
		for (const c of spec.children) {
			if (!Object.prototype.hasOwnProperty.call(lattice.actions, c)) {
				throw new Error(`action '${id}' references unknown child '${c}'`);
			}
		}
	}
	return true;
}

/**
 * Detects cycles in the directed capability graph (edges from parent -> child
 * and action -> children). Throws an Error naming the cycle path if found.
 */
function detectCycles(actions) {
	const adj = new Map();
	for (const id of Object.keys(actions)) {
		adj.set(id, new Set());
	}
	for (const [id, spec] of Object.entries(actions)) {
		for (const child of spec.children || []) {
			if (adj.has(id)) adj.get(id).add(child);
		}
		for (const parent of spec.parents || []) {
			if (adj.has(parent)) adj.get(parent).add(id);
		}
	}

	// 0 = unvisited, 1 = visiting (on stack), 2 = visited
	const state = new Map();
	const stack = [];

	function dfs(node) {
		state.set(node, 1);
		stack.push(node);
		for (const next of adj.get(node) || []) {
			const nextState = state.get(next) || 0;
			if (nextState === 1) {
				const start = stack.indexOf(next);
				const cyclePath = [...stack.slice(start), next].join(" -> ");
				throw new Error(`cycle detected in capability lattice: ${cyclePath}`);
			}
			if (nextState === 0) {
				dfs(next);
			}
		}
		stack.pop();
		state.set(node, 2);
	}

	for (const id of Object.keys(actions)) {
		if ((state.get(id) || 0) === 0) {
			dfs(id);
		}
	}
	return true;
}

function latticeEntries(tools) {
	return tools
		.map((t) =>
			[
				`  ${PREFIX}${t}:`,
				"    category: external_event",
				"    parents: []",
				"    children: []",
				`    agent_permission: ["${AGENT}"]`,
			].join("\n"),
		)
		.join("\n");
}

function gapText(tools) {
	const rows = tools
		.map((t) => `    - agent_id: ${AGENT}\n      action: ${PREFIX}${t}`)
		.join("\n");
	return `address:
  domain: dev.aep.caw
  id: claude-code.v1

pattern: |
  Hub grant of the ShadiBrain Claude Code admission gate. The hook aep-admit.js
  evaluates each tool call as claude-code on the path claude:<tool_name>. Admit
  lets the call through only on this grant and the matching grant in the lattice.
  Generated by aep-build-policy.js from tools.txt. Do not edit by hand.

weight: 1.0

composition:
  type: atomic

metadata:
  provenance: "shadibrain"
  version: "1.0.0"
  stability: stable
  wrap: caw
  agent_permission:
${rows}
`;
}

function compilePolicy(latticeYamlText, toolsText) {
	const lattice = parseLatticeYaml(latticeYamlText);
	const tools = parseToolsText(toolsText);

	const mergedActions = { ...lattice.actions };
	for (const t of tools) {
		const actionId = `${PREFIX}${t}`;
		mergedActions[actionId] = {
			label: t,
			category: "external_event",
			parents: [],
			children: [],
			constraints: [],
			agent_permission: [AGENT],
		};
	}

	const mergedLattice = {
		...lattice,
		actions: mergedActions,
	};

	validateLattice(mergedLattice);
	detectCycles(mergedLattice.actions);

	const allowedTools = {};
	for (const t of tools) {
		allowedTools[t] = {
			action: `${PREFIX}${t}`,
			agent: AGENT,
			category: "external_event",
		};
	}

	const canonicalCore = JSON.stringify({
		aepVersion: mergedLattice.aep_version,
		latticeRevision: mergedLattice.lattice_revision,
		agent: AGENT,
		tools,
		actions: mergedLattice.actions,
	});
	const sha256 = crypto.createHash("sha256").update(canonicalCore).digest("hex");

	const policyJson = {
		schemaVersion: 1,
		aepVersion: mergedLattice.aep_version,
		dynaepVersion: mergedLattice.dynaep_version || "1.0.0",
		latticeRevision: mergedLattice.lattice_revision,
		agent: AGENT,
		prefix: PREFIX,
		toolCount: tools.length,
		tools,
		allowedTools,
		actions: mergedLattice.actions,
		sha256,
	};

	const baseClean = latticeYamlText.replace(/\s+$/, "");
	const mergedYaml = `${baseClean}\n${latticeEntries(tools)}\n`;
	const gap = gapText(tools);

	return { policyJson, mergedYaml, gap, tools };
}

function buildPolicy({
	outDir,
	latticePath = path.join(__dirname, "lattice.base.yaml"),
	toolsPath = path.join(__dirname, "tools.txt"),
}) {
	if (!outDir) {
		throw new Error("outDir is required");
	}
	const latticeYamlText = fs.readFileSync(latticePath, "utf8");
	const toolsText = fs.readFileSync(toolsPath, "utf8");
	const compiled = compilePolicy(latticeYamlText, toolsText);

	fs.mkdirSync(outDir, { recursive: true });
	const policyJsonPath = path.join(outDir, "policy.json");
	const latticeOutPath = path.join(outDir, "lattice.yaml");
	const gapOutPath = path.join(outDir, "caw-claude-code.gap");

	fs.writeFileSync(policyJsonPath, `${JSON.stringify(compiled.policyJson, null, 2)}\n`, "utf8");
	fs.writeFileSync(latticeOutPath, compiled.mergedYaml, "utf8");
	fs.writeFileSync(gapOutPath, compiled.gap, "utf8");

	return {
		outDir,
		policyJsonPath,
		latticeOutPath,
		gapOutPath,
		toolCount: compiled.tools.length,
		sha256: compiled.policyJson.sha256,
	};
}

function main(argv = process.argv.slice(2)) {
	let outDir = "";
	let latticePath = path.join(__dirname, "lattice.base.yaml");
	let toolsPath = path.join(__dirname, "tools.txt");

	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === "--lattice" && argv[i + 1]) {
			latticePath = argv[++i];
		} else if (a === "--tools" && argv[i + 1]) {
			toolsPath = argv[++i];
		} else if (!a.startsWith("-") && !outDir) {
			outDir = a;
		}
	}

	if (!outDir) {
		throw new Error("usage: aep-build-policy.js <outDir> [--lattice FILE] [--tools FILE]");
	}

	const res = buildPolicy({ outDir, latticePath, toolsPath });
	console.log(`policy built: ${res.toolCount} tools -> ${res.outDir} (sha256=${res.sha256.slice(0, 12)})`);
	return res;
}

module.exports = {
	AGENT,
	PREFIX,
	TOOL_RE,
	ACTION_RE,
	VALID_CATEGORIES,
	parseLatticeYaml,
	parseToolsText,
	readTools,
	validateLattice,
	detectCycles,
	compilePolicy,
	buildPolicy,
	main,
};

if (require.main === module) {
	try {
		main();
	} catch (err) {
		console.error(`aep-build-policy: ${err.message}`);
		process.exit(1);
	}
}
