const path = require("node:path");
const { InputError, identifier, safeText, readJsonFile, fileExists, resolvePath, parseFiniteNumber } = require("./outcomes-io");

const PREFS_TOP_KEYS = new Set([
	"version",
	"allowOutcomeRanking",
	"minEvidence",
	"excludeNearLimit",
	"maxBurnPct",
	"enabledModels",
	"disabledModels",
	"disabledProviders",
	"routes",
]);

const PREFS_ROUTE_KEYS = new Set([
	"pin",
	"prefer",
	"enabledModels",
	"disabledModels",
	"disabledProviders",
	"maxCostUsd",
]);

function normalizeCandidate(entry, index) {
	if (!entry || typeof entry !== "object" || (entry.enabled !== undefined && typeof entry.enabled !== "boolean")) {
		throw new InputError("Invalid route-matrix entry");
	}
	const optional = (value) => value == null ? null : identifier(value, "candidate metadata", true);
	return {
		matrixIndex: index,
		provider: identifier(entry.provider, "provider"),
		model: identifier(entry.model, "model", true),
		level: identifier(entry.level ?? entry.effort ?? "medium", "level"),
		via: optional(entry.via),
		optionId: optional(entry.optionId),
		subagent: optional(entry.subagent_type ?? entry.subagent),
		enabled: entry.enabled !== false,
	};
}

function discoverMatrixPath(explicitPath) {
	if (explicitPath) return resolvePath(explicitPath);
	const envPath = (
		process.env.SHADIBRAIN_ROUTE_MATRIX ||
		process.env.SUPERBRAIN_ROUTE_MATRIX ||
		""
	).trim();
	if (envPath) return resolvePath(envPath);
	const candidates = [
		path.resolve(__dirname, "..", "route-matrix.json"),
		path.resolve(__dirname, "..", "src", "router", "route-matrix.json"),

	];
	for (const candidate of candidates) {
		if (fileExists(candidate)) return candidate;
	}
	throw new InputError(
		"route-matrix.json not found; pass --matrix <path> or set SHADIBRAIN_ROUTE_MATRIX",
	);
}

function loadMatrix(explicitPath) {
	const filePath = discoverMatrixPath(explicitPath);
	const data = readJsonFile(filePath, "route-matrix");
	if (!data || typeof data !== "object" || !data.routes || typeof data.routes !== "object" || Array.isArray(data.routes)) {
		throw new InputError(`route-matrix missing routes object`);
	}
	if (data.pools !== undefined && data.pools !== null) {
		if (typeof data.pools !== "object" || Array.isArray(data.pools)) {
			throw new InputError("route-matrix pools must be an object");
		}
		for (const poolName of Object.keys(data.pools)) {
			identifier(poolName, "pool");
			const members = data.pools[poolName];
			if (!Array.isArray(members)) {
				throw new InputError("route-matrix pool must be an array");
			}
			for (const id of members) identifier(id, "account");
		}
	}
	const routeNames = Object.keys(data.routes);
	if (routeNames.length === 0) {
		throw new InputError(`route-matrix has empty routes object`);
	}
	for (const name of routeNames) {
		identifier(name, "route");
		const route = data.routes[name];
		if (route?.when != null) safeText(route.when, "route description");
		if (!route || !Array.isArray(route.chain) || route.chain.length === 0) {
			throw new InputError(`route-matrix route has missing or empty chain`);
		}
		route.chain.forEach(normalizeCandidate);
	}
	return { filePath, data };
}

function discoverHealthPath(explicitPath, disableHealth) {
	if (disableHealth) return null;
	if (explicitPath) return { filePath: resolvePath(explicitPath) };
	const envPath = (
		process.env.SHADIBRAIN_ACCOUNT_HEALTH ||
		process.env.SUPERBRAIN_ACCOUNT_HEALTH ||
		""
	).trim();
	if (envPath) return { filePath: resolvePath(envPath) };
	const candidates = [
		path.resolve(__dirname, "..", "runtime", "account-health.json"),

	];
	for (const candidate of candidates) {
		if (fileExists(candidate)) return { filePath: candidate };
	}
	return null;
}

function loadHealth(explicitPath, disableHealth) {
	const found = discoverHealthPath(explicitPath, disableHealth);
	if (!found) return { filePath: null, data: null };
	const data = readJsonFile(found.filePath, "health");
	if (!data || typeof data !== "object" || Array.isArray(data)) {
		throw new InputError(`health file must contain a JSON object`);
	}
	return { filePath: found.filePath, data };
}

function validateStringArray(val, label) {
	if (val === undefined) return [];
	if (!Array.isArray(val) || !val.every((x) => typeof x === "string" && x.trim().length > 0)) {
		throw new InputError(`Invalid ${label}: expected array of non-empty strings`);
	}
	return val.map((x) => identifier(x, "preference token", true));
}

function validateRoutePrefs(rName, rCfg) {
	if (!rCfg || typeof rCfg !== "object" || Array.isArray(rCfg)) {
		throw new InputError(`project prefs routes.${rName} must be an object`);
	}
	for (const rk of Object.keys(rCfg)) {
		if (!PREFS_ROUTE_KEYS.has(rk)) {
			throw new InputError("Unknown project prefs key in route");
		}
	}
	if (rCfg.pin !== undefined && rCfg.pin !== null && (typeof rCfg.pin !== "string" || !rCfg.pin.trim())) {
		throw new InputError(`project prefs routes.${rName}.pin must be a non-empty string`);
	}
	return {
		pin: rCfg.pin ? identifier(rCfg.pin, "pin", true) : null,
		prefer: validateStringArray(rCfg.prefer, `prefs.routes.${rName}.prefer`),
		enabledModels: validateStringArray(rCfg.enabledModels, `prefs.routes.${rName}.enabledModels`),
		disabledModels: validateStringArray(rCfg.disabledModels, `prefs.routes.${rName}.disabledModels`),
		disabledProviders: validateStringArray(rCfg.disabledProviders, `prefs.routes.${rName}.disabledProviders`),
		maxCostUsd:
			rCfg.maxCostUsd === undefined || rCfg.maxCostUsd === null
				? null
				: parseFiniteNumber(rCfg.maxCostUsd, `prefs.routes.${rName}.maxCostUsd`, { min: 0, max: 1000 }),
	};
}

function loadPrefs(explicitPath, projectDir) {
	let filePath = null;
	if (explicitPath) {
		filePath = resolvePath(explicitPath);
	} else if (projectDir) {
		safeText(projectDir, "project");
		const candidate = path.join(resolvePath(projectDir), ".shadibrain", "route-prefs.json");
		if (fileExists(candidate)) filePath = candidate;
	}
	if (!filePath) return { filePath: null, data: null };
	const raw = readJsonFile(filePath, "project prefs");
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new InputError(`project prefs must be a JSON object`);
	}
	for (const key of Object.keys(raw)) {
		if (!PREFS_TOP_KEYS.has(key)) {
			throw new InputError("Unknown project prefs key");
		}
	}
	if (raw.allowOutcomeRanking !== undefined && typeof raw.allowOutcomeRanking !== "boolean") {
		throw new InputError("project prefs allowOutcomeRanking must be boolean");
	}
	if (raw.excludeNearLimit !== undefined && typeof raw.excludeNearLimit !== "boolean") {
		throw new InputError("project prefs excludeNearLimit must be boolean");
	}
	return { filePath, data: normalizePrefs(raw) };
}

function normalizePrefs(raw) {
	const normalizedRoutes = Object.create(null);
	if (raw.routes !== undefined) {
		if (!raw.routes || typeof raw.routes !== "object" || Array.isArray(raw.routes)) {
			throw new InputError("project prefs routes must be an object");
		}
		for (const rName of Object.keys(raw.routes)) {
			identifier(rName, "route");
			normalizedRoutes[rName] = validateRoutePrefs(rName, raw.routes[rName]);
		}
	}
	return {
		allowOutcomeRanking: raw.allowOutcomeRanking === true,
		minEvidence: parseFiniteNumber(raw.minEvidence, "prefs.minEvidence", {
			min: 1,
			max: 1000,
			integer: true,
		}),
		excludeNearLimit: raw.excludeNearLimit === true,
		maxBurnPct: parseFiniteNumber(raw.maxBurnPct, "prefs.maxBurnPct", { min: 1, max: 1000 }),
		enabledModels: validateStringArray(raw.enabledModels, "prefs.enabledModels"),
		disabledModels: validateStringArray(raw.disabledModels, "prefs.disabledModels"),
		disabledProviders: validateStringArray(raw.disabledProviders, "prefs.disabledProviders"),
		routes: normalizedRoutes,
	};
}

module.exports = { loadMatrix, loadHealth, loadPrefs, normalizeCandidate, validateStringArray };
