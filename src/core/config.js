// shadibrain core configuration loader: merges profile defaults, shadibrain.config.json, and env overrides.
const fs = require("fs");
const os = require("os");
const path = require("path");

const PROFILES = {
	minimal: {
		profile: "minimal",
		guards: {
			bashGuard: true,
			dlpWriteGuard: true,
			lintGate: false,
			loopBreaker: false,
			goGate: false,
			verificationGate: true,
			aepLattice: false,
		},
		budgets: {
			alwaysLoadedWarnChars: 12000,
			alwaysLoadedFailChars: 20000,
			hookOutputCapChars: 9500,
			ledgerInjectCapChars: 1500,
			contextPackCapChars: 1200,
		},
		boosters: {
			enabled: false,
			pythonBin: process.platform === "win32" ? "python" : "python3",
			mcpServer: false,
			dynamicSkillRouter: false,
		},
		memory: {
			ledgerDir: "",
			vaultDir: "",
			sessionCapture: false,
			maxSessionNotes: 50,
		},
		presets: {
			conciseSte: false,
			noEmDash: false,
			obsidianVault: false,
		},
	},
	standard: {
		profile: "standard",
		guards: {
			bashGuard: true,
			dlpWriteGuard: true,
			lintGate: true,
			loopBreaker: true,
			goGate: false,
			verificationGate: true,
			aepLattice: false,
		},
		budgets: {
			alwaysLoadedWarnChars: 12000,
			alwaysLoadedFailChars: 20000,
			hookOutputCapChars: 9500,
			ledgerInjectCapChars: 1500,
			contextPackCapChars: 1200,
		},
		boosters: {
			enabled: true,
			pythonBin: process.platform === "win32" ? "python" : "python3",
			mcpServer: true,
			dynamicSkillRouter: false,
		},
		memory: {
			ledgerDir: "",
			vaultDir: "",
			sessionCapture: false,
			maxSessionNotes: 50,
		},
		presets: {
			conciseSte: false,
			noEmDash: false,
			obsidianVault: false,
		},
	},
	full: {
		profile: "full",
		guards: {
			bashGuard: true,
			dlpWriteGuard: true,
			lintGate: true,
			loopBreaker: true,
			goGate: true,
			verificationGate: true,
			aepLattice: true,
		},
		budgets: {
			alwaysLoadedWarnChars: 12000,
			alwaysLoadedFailChars: 20000,
			hookOutputCapChars: 9500,
			ledgerInjectCapChars: 1500,
			contextPackCapChars: 1200,
		},
		boosters: {
			enabled: true,
			pythonBin: process.platform === "win32" ? "python" : "python3",
			mcpServer: true,
			dynamicSkillRouter: true,
		},
		memory: {
			ledgerDir: "",
			vaultDir: "",
			sessionCapture: false,
			maxSessionNotes: 50,
		},
		presets: {
			conciseSte: false,
			noEmDash: false,
			obsidianVault: false,
		},
	},
};

function claudeDir() {
	const env = (process.env.CLAUDE_CONFIG_DIR || "").trim();
	return env ? path.resolve(env) : path.join(os.homedir(), ".claude");
}

function shadibrainHome() {
	const env = (process.env.SHADIBRAIN_HOME || "").trim();
	return env ? path.resolve(env) : path.join(claudeDir(), "shadibrain");
}

function runtimeDir() {
	return path.join(shadibrainHome(), "runtime");
}

function defaultConfigPath() {
	return path.join(shadibrainHome(), "shadibrain.config.json");
}

function deepMerge(base, override) {
	if (!override || typeof override !== "object" || Array.isArray(override))
		return structuredClone(base);
	const out = structuredClone(base);
	for (const [k, v] of Object.entries(override)) {
		if (
			v &&
			typeof v === "object" &&
			!Array.isArray(v) &&
			out[k] &&
			typeof out[k] === "object"
		) {
			out[k] = deepMerge(out[k], v);
		} else if (v !== undefined) {
			out[k] = v;
		}
	}
	return out;
}

function envBool(name, fallback) {
	const raw = process.env[name];
	if (raw === "0" || raw === "false") return false;
	if (raw === "1" || raw === "true") return true;
	return fallback;
}

function loadConfig(configPath) {
	const file =
		configPath || process.env.SHADIBRAIN_CONFIG || defaultConfigPath();
	let user = {};
	try {
		if (fs.existsSync(file)) {
			user = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
		}
	} catch {
		user = {};
	}

	const profileName = PROFILES[user.profile] ? user.profile : "standard";
	const cfg = deepMerge(PROFILES[profileName], user);
	const validPresetKeys = new Set(Object.keys(PROFILES[profileName].presets));
	for (const k of Object.keys(cfg.presets || {})) {
		if (!validPresetKeys.has(k)) delete cfg.presets[k];
	}

	// Explicit environment overrides take precedence for emergency off-switches or CI
	cfg.guards.bashGuard = envBool("SHADIBRAIN_BASH_GUARD", cfg.guards.bashGuard);
	cfg.guards.dlpWriteGuard = envBool(
		"SHADIBRAIN_DLP_GUARD",
		cfg.guards.dlpWriteGuard,
	);
	cfg.guards.lintGate = envBool("SHADIBRAIN_LINT_GATE", cfg.guards.lintGate);
	cfg.guards.loopBreaker = envBool(
		"SHADIBRAIN_LOOP_BREAKER",
		cfg.guards.loopBreaker,
	);
	cfg.guards.goGate = envBool("SHADIBRAIN_GO_GATE", cfg.guards.goGate);
	cfg.guards.verificationGate = envBool(
		"SHADIBRAIN_VERIFY_GATE",
		cfg.guards.verificationGate,
	);

	cfg.presets.conciseSte = envBool(
		"SHADIBRAIN_PRESET_CONCISE",
		cfg.presets.conciseSte,
	);
	cfg.presets.noEmDash = envBool("SHADIBRAIN_NO_EM_DASH", cfg.presets.noEmDash);
	cfg.presets.obsidianVault = envBool(
		"SHADIBRAIN_PRESET_OBSIDIAN",
		cfg.presets.obsidianVault,
	);

	if (process.env.SHADIBRAIN_VAULT) {
		cfg.memory.vaultDir = path.resolve(process.env.SHADIBRAIN_VAULT);
	}
	cfg.memory.sessionCapture = envBool(
		"SHADIBRAIN_SESSION_CAPTURE",
		cfg.memory.sessionCapture,
	);
	if (!cfg.memory.ledgerDir) {
		cfg.memory.ledgerDir = path.join(shadibrainHome(), "memory", "ledgers");
	}
	return cfg;
}

module.exports = {
	PROFILES,
	claudeDir,
	shadibrainHome,
	runtimeDir,
	defaultConfigPath,
	deepMerge,
	loadConfig,
};
