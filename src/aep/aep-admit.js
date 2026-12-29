#!/usr/bin/env node
"use strict";

// ShadiBrain AEP PreToolUse Admission Controller Hook (zero runtime dependencies).
// Evaluates every tool call against the compiled capability lattice (`policy.json`),
// optional temporary grants (`grants.json`), verbatim field byte caps, Bash/PowerShell
// firewall rules, and 15-pattern DLP secret scanning.
//
// Modes (via SHADIBRAIN_AEP_MODE or opts.mode):
//   - enforce (default): fail-closed; exits 2 on deny, 0 on allow/ask
//   - audit            : logs all verdicts to aep-journal.jsonl, never blocks (exits 0)
//   - off              : bypasses evaluation immediately (exits 0)
//
// Audit journal entries are strictly secret-redacted via `src/core/lib.js#redact`.

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { classify: classifyBash, formatHookDecision } = require("../guards/bash-guard");
const { detectSecrets, redact } = require("../core/lib");
const { compilePolicy, TOOL_RE } = require("./aep-build-policy");

const VALID_MODES = new Set(["enforce", "audit", "off"]);
const MAX_VERBATIM_BYTES = 100000;
const AGENT_ID = "claude-code";

const DEFAULT_VERBATIM = {
	Bash: ["command"],
	PowerShell: ["command"],
	WebFetch: ["url"],
	WebSearch: ["query"],
	Write: ["file_path"],
	Edit: ["file_path"],
	MultiEdit: ["file_path"],
	NotebookEdit: ["notebook_path"],
};

const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);
const WIN_DEVICE_PREFIX_RE = /^(?:\\\\[?.]\\|\/\/[?.]\/)/;

function normalizeAndResolvePath(rawPath, opts = {}) {
	if (typeof rawPath !== "string" || !rawPath.trim()) {
		return { ok: true, normalized: "" };
	}
	if (rawPath.includes("\0")) {
		return { ok: false, reason: "path contains NUL byte" };
	}
	if (WIN_DEVICE_PREFIX_RE.test(rawPath.trim())) {
		return { ok: false, reason: "Windows device/extended path prefix is not permitted" };
	}
	const baseDir = opts.workspaceRoot ? path.resolve(opts.workspaceRoot) : process.cwd();
	const abs = path.resolve(baseDir, rawPath);

	// Resolve symlinks on existing file or nearest existing ancestor directory
	let resolved = abs;
	try {
		if (fs.existsSync(abs)) {
			resolved = fs.realpathSync(abs);
		} else {
			let cur = path.dirname(abs);
			const tail = [path.basename(abs)];
			while (cur && cur !== path.dirname(cur) && !fs.existsSync(cur)) {
				tail.unshift(path.basename(cur));
				cur = path.dirname(cur);
			}
			if (cur && fs.existsSync(cur)) {
				resolved = path.join(fs.realpathSync(cur), ...tail);
			}
		}
	} catch {
		resolved = abs;
	}

	const normalized = resolved.replace(/\\/g, "/");
	if (opts.workspaceRoot) {
		let rootReal = path.resolve(opts.workspaceRoot);
		try {
			if (fs.existsSync(rootReal)) rootReal = fs.realpathSync(rootReal);
		} catch {
			// keep resolved root
		}
		const rel = path.relative(rootReal, resolved);
		if (rel.startsWith("..") || path.isAbsolute(rel)) {
			return {
				ok: false,
				normalized,
				reason: `path escapes workspace root via traversal or symlink (${rawPath})`,
			};
		}
	}
	return { ok: true, normalized };
}

const DASH_CODES = [0x2013, 0x2014, 0x2015, 0x2212, 0x2500, 0x2501, 0x2e3a, 0x2e3b];
const DASH_LOOKALIKES = new RegExp(`[${String.fromCharCode(...DASH_CODES)}]`, "g");
const SPACED_SIGNS = new RegExp(
	`([?!\\[\\]()${String.fromCharCode(0xff1f, 0xff01)}])(?=[A-Za-z0-9])`,
	"g",
);

let cachedDefaultPolicy = null;

function spaceDigits(s) {
	return String(s).replace(/[0-9]/g, (d) => `${d}_`);
}

function normalizeForWriting(text) {
	return String(text || "")
		.replace(DASH_LOOKALIKES, "-")
		.replace(/ -- /g, " - ")
		.replace(/,(?=\S)/g, ", ")
		.replace(/, (and|or) /g, " $1 ")
		.replace(SPACED_SIGNS, "$1 ")
		.replace(/(?<=\S)([)\]])/g, " $1")
		.replace(/(?<=\S)[ \t]+;/g, ";");
}

function resolveAepDir(customDir) {
	if (customDir) return path.resolve(customDir);
	if (process.env.SHADIBRAIN_AEP_DIR) {
		return path.resolve(process.env.SHADIBRAIN_AEP_DIR);
	}
	const sbHome = process.env.SHADIBRAIN_HOME
		? path.resolve(process.env.SHADIBRAIN_HOME)
		: path.join(os.homedir(), ".claude", "shadibrain");
	return path.join(sbHome, "aep");
}

function resolveMode(explicitMode, aepDir) {
	if (explicitMode) {
		const raw = String(explicitMode).trim().toLowerCase();
		return VALID_MODES.has(raw) ? raw : "enforce";
	}
	const envRaw = String(process.env.SHADIBRAIN_AEP_MODE || "").trim().toLowerCase();
	if (VALID_MODES.has(envRaw)) return envRaw;

	const modeFile = path.join(resolveAepDir(aepDir), "mode.json");
	if (fs.existsSync(modeFile)) {
		try {
			const data = JSON.parse(fs.readFileSync(modeFile, "utf8"));
			const fileMode = String(data?.mode || "").trim().toLowerCase();
			if (VALID_MODES.has(fileMode)) return fileMode;
		} catch {
			// Fall back to fail-closed enforce on corrupt mode.json
		}
	}
	return "enforce";
}

function loadDefaultPolicy() {
	if (cachedDefaultPolicy) return cachedDefaultPolicy;
	const latticeYaml = fs.readFileSync(path.join(__dirname, "lattice.base.yaml"), "utf8");
	const toolsTxt = fs.readFileSync(path.join(__dirname, "tools.txt"), "utf8");
	cachedDefaultPolicy = compilePolicy(latticeYaml, toolsTxt).policyJson;
	return cachedDefaultPolicy;
}

function loadPolicy(policyPath) {
	if (policyPath && fs.existsSync(policyPath)) {
		const raw = JSON.parse(fs.readFileSync(policyPath, "utf8"));
		if (!raw || typeof raw !== "object" || !raw.allowedTools) {
			throw new Error(`invalid policy.json at ${policyPath}`);
		}
		return raw;
	}
	return loadDefaultPolicy();
}

function loadActiveGrants(grantsPath, nowMs = Date.now()) {
	const active = new Map();
	if (!grantsPath || !fs.existsSync(grantsPath)) return active;
	try {
		const data = JSON.parse(fs.readFileSync(grantsPath, "utf8"));
		const rows = Array.isArray(data && data.grants) ? data.grants : [];
		for (const g of rows) {
			if (!g || typeof g.tool !== "string") continue;
			const exp = typeof g.expiresAt === "number" ? g.expiresAt : Date.parse(g.expiresAt || "");
			if (!Number.isFinite(exp) || exp > nowMs) {
				active.set(g.tool, g);
			}
		}
	} catch (_) {
		// Corrupt grants file is ignored (fail-closed: no grants loaded)
	}
	return active;
}

function sanitizeJournalText(text, maxLen = 400) {
	const cleaned = redact(String(text || ""))
		.replace(/\r?\n/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned;
}

function appendJournal(journalPath, record) {
	if (!journalPath) return false;
	const safeRecord = {
		ts: record.ts || new Date().toISOString(),
		mode: record.mode || "enforce",
		decision: record.decision || "deny",
		enforcedDecision: record.enforcedDecision || record.decision || "deny",
		tool: String(record.tool || "unknown").slice(0, 120),
		actionPath: String(record.actionPath || "claude:unknown").slice(0, 140),
		sessionId: String(record.sessionId || "none").slice(0, 120),
		inputBytes: Number(record.inputBytes || 0),
		inputSha256: String(record.inputSha256 || ""),
		walls: (record.walls || []).map((w) => ({
			id: String(w.id || "wall"),
			reason: sanitizeJournalText(w.reason || "", 240),
		})),
		reason: sanitizeJournalText(record.reason || "", 400),
	};
	try {
		fs.mkdirSync(path.dirname(journalPath), { recursive: true });
		fs.appendFileSync(journalPath, `${JSON.stringify(safeRecord)}\n`, "utf8");
		return true;
	} catch (_) {
		return false;
	}
}

function evaluateCall(input, opts = {}) {
	const mode = resolveMode(opts.mode, opts.aepDir);
	if (mode === "off") {
		return {
			mode,
			decision: "allow",
			enforcedDecision: "allow",
			tool: (input && input.tool_name) || "unknown",
			actionPath: `claude:${(input && input.tool_name) || "unknown"}`,
			walls: [],
			reason: "aep mode is off",
			inputBytes: 0,
			inputSha256: "",
		};
	}

	const aepDir = resolveAepDir(opts.aepDir);
	const policyPath = opts.policyPath || path.join(aepDir, "policy.json");
	const grantsPath = opts.grantsPath || path.join(aepDir, "grants.json");
	const nowMs = typeof opts.nowMs === "number" ? opts.nowMs : Date.now();
	const verbatimMap = opts.verbatim || DEFAULT_VERBATIM;

	if (!input || typeof input !== "object" || typeof input.tool_name !== "string" || !TOOL_RE.test(input.tool_name)) {
		return {
			mode,
			decision: "deny",
			enforcedDecision: mode === "audit" ? "allow" : "deny",
			tool: String((input && input.tool_name) || "invalid").slice(0, 120),
			actionPath: "claude:invalid",
			walls: [{ id: "SchemaGuard", reason: "hook input has no valid tool_name" }],
			reason: "hook input has no valid tool_name",
			inputBytes: 0,
			inputSha256: "",
		};
	}

	const tool = input.tool_name;
	const actionPath = `claude:${tool}`;
	const toolInput = input.tool_input && typeof input.tool_input === "object" ? input.tool_input : {};
	const serialized = JSON.stringify(toolInput);
	const inputBytes = Buffer.byteLength(serialized, "utf8");
	const inputSha256 = crypto.createHash("sha256").update(serialized).digest("hex");
	const walls = [];

	// 1. Capability lattice allowlist + temporary grants check
	let policy;
	try {
		policy = opts.policy || loadPolicy(policyPath);
	} catch (err) {
		walls.push({ id: "PolicyLoad", reason: err.message });
		return {
			mode,
			decision: "deny",
			enforcedDecision: mode === "audit" ? "allow" : "deny",
			tool,
			actionPath,
			walls,
			reason: err.message,
			inputBytes,
			inputSha256,
		};
	}

	const grants = loadActiveGrants(grantsPath, nowMs);
	const inAllowlist = Boolean(policy.allowedTools && policy.allowedTools[tool]);
	const hasGrant = grants.has(tool);

	if (!inAllowlist && !hasGrant) {
		walls.push({
			id: "CapabilityLattice",
			reason: `unknown action_path '${actionPath}' (tool not in AEP allowlist)`,
		});
	}

	// 2. Verbatim field byte cap
	for (const fieldName of verbatimMap[tool] || []) {
		const val = toolInput[fieldName];
		if (typeof val !== "string") continue;
		const bytes = Buffer.byteLength(val, "utf8");
		if (bytes > MAX_VERBATIM_BYTES) {
			walls.push({
				id: "VerbatimLimit",
				reason: `${tool}.${fieldName} exceeds ${MAX_VERBATIM_BYTES} bytes (${bytes})`,
			});
		}
	}

	// 3. Shell destructive-command admission wall (delegates to bash-guard lexer)
	let askReason = "";
	if (SHELL_TOOLS.has(tool) && typeof toolInput.command === "string") {
		const verdict = classifyBash(toolInput.command, {
			powershell: tool === "PowerShell",
			home: opts.home || os.homedir(),
		});
		if (verdict && verdict.decision === "deny") {
			walls.push({
				id: "DestructiveShell",
				reason: verdict.reason || "blocked destructive shell command",
			});
		} else if (verdict && verdict.decision === "ask") {
			askReason = verdict.reason || "destructive shell command requires confirmation";
			if (opts.strictAsk) {
				walls.push({ id: "DestructiveShell", reason: askReason });
			}
		}
	}

	// 4. Secret DLP + Windows path/symlink traversal admission wall on file-write tools
	if (WRITE_TOOLS.has(tool)) {
		const targetFile = toolInput.file_path || toolInput.notebook_path;
		if (typeof targetFile === "string" && targetFile.length > 0) {
			const pathCheck = normalizeAndResolvePath(targetFile, {
				workspaceRoot: opts.workspaceRoot,
			});
			if (!pathCheck.ok) {
				walls.push({
					id: "PathTraversal",
					reason: pathCheck.reason,
				});
			}
		}
		const secrets = detectSecrets(serialized);
		if (secrets.length > 0) {
			const names = [...new Set(secrets.map((s) => s.name || s.rule || "secret"))];
			walls.push({
				id: "SecretDLP",
				reason: `hardcoded secret detected (${names.join(", ")})`,
			});
		}
	}

	let decision = "allow";
	let reason = "admitted";
	if (walls.length > 0) {
		decision = "deny";
		reason = walls.map((w) => `${w.id}: ${w.reason}`).join(" | ");
	} else if (askReason) {
		decision = "ask";
		reason = `DestructiveShell: ${askReason}`;
	}

	const enforcedDecision = mode === "audit" && decision === "deny" ? "allow" : decision;

	return {
		mode,
		decision,
		enforcedDecision,
		tool,
		actionPath,
		walls,
		reason,
		inputBytes,
		inputSha256,
		sessionId: String(input.session_id || "none"),
		grantedByOverride: !inAllowlist && hasGrant,
	};
}

function admit(input, opts = {}) {
	const result = evaluateCall(input, opts);
	if (result.mode !== "off" && opts.journal !== false) {
		const aepDir = resolveAepDir(opts.aepDir);
		const journalPath = opts.journalPath || path.join(aepDir, "aep-journal.jsonl");
		appendJournal(journalPath, result);
	}
	return result;
}

function readStdin() {
	return new Promise((resolve, reject) => {
		const chunks = [];
		process.stdin.on("data", (c) => chunks.push(c));
		process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		process.stdin.on("error", reject);
	});
}

async function runHook() {
	const mode = resolveMode();
	if (mode === "off") process.exit(0);

	let input;
	try {
		input = JSON.parse(await readStdin());
	} catch (err) {
		const msg = `AEP admission BLOCKED this call: hook input is not JSON (${err.message}).\n`;
		if (mode === "audit") {
			appendJournal(path.join(resolveAepDir(), "aep-journal.jsonl"), {
				mode,
				decision: "deny",
				enforcedDecision: "allow",
				tool: "malformed",
				actionPath: "claude:malformed",
				walls: [{ id: "SchemaGuard", reason: err.message }],
				reason: err.message,
			});
			process.exit(0);
		}
		fs.writeSync(2, msg);
		process.exit(2);
	}

	const verdict = admit(input, { mode });
	if (verdict.enforcedDecision === "deny") {
		fs.writeSync(
			2,
			`AEP admission BLOCKED ${verdict.actionPath}: ${sanitizeJournalText(verdict.reason, 500)}\n`,
		);
		process.exit(2);
	}
	process.exit(0);
}

function toHookDecision(verdict) {
	const decision = verdict?.enforcedDecision || verdict?.decision || "allow";
	return formatHookDecision(decision, verdict?.reason || "admitted", "aep-admit");
}

/**
 * Resolve cross-gate precedence:
 *   hard-deny (bash-guard deny) > AEP deny > ask (bash-guard or AEP) > allow.
 */
function resolveGatePrecedence(bashVerdict, aepVerdict) {
	const bDec = bashVerdict?.decision || "allow";
	const aDec = aepVerdict?.enforcedDecision || aepVerdict?.decision || "allow";

	if (bDec === "deny") {
		return {
			winner: "bash-guard",
			...formatHookDecision("deny", bashVerdict.reason || "hard deny", "bash-guard"),
		};
	}
	if (aDec === "deny") {
		return {
			winner: "aep-admit",
			...formatHookDecision("deny", aepVerdict.reason || "AEP denied", "aep-admit"),
		};
	}
	if (bDec === "ask") {
		return {
			winner: "bash-guard",
			...formatHookDecision("ask", bashVerdict.reason || "confirmation required", "bash-guard"),
		};
	}
	if (aDec === "ask") {
		return {
			winner: "aep-admit",
			...formatHookDecision("ask", aepVerdict.reason || "confirmation required", "aep-admit"),
		};
	}
	return {
		winner: "allow",
		...formatHookDecision("allow", "admitted by all gates", "aep-admit"),
	};
}

module.exports = {
	AGENT_ID,
	DEFAULT_VERBATIM,
	MAX_VERBATIM_BYTES,
	VALID_MODES,
	spaceDigits,
	normalizeForWriting,
	resolveAepDir,
	resolveMode,
	normalizeAndResolvePath,
	loadPolicy,
	loadActiveGrants,
	sanitizeJournalText,
	appendJournal,
	evaluateCall,
	admit,
	toHookDecision,
	resolveGatePrecedence,
};

if (require.main === module) {
	runHook().catch((err) => {
		fs.writeSync(2, `AEP admission BLOCKED this call: internal error (${err.message}).\n`);
		process.exit(2);
	});
}
