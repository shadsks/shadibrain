const { InputError, identifier, parseTimestampMs } = require("./outcomes-io");

const CLAUDE_NAMES = new Set(["cc", "claude", "claude-code", "claudeagent"]);
const TIMED = new Set(["cooldown", "exhausted", "quota_exhausted", "degraded"]);
const HEALTHY = new Set(["available", "healthy", "ok", "near_limit"]);
const BLOCKED = new Set(["disabled", "disconnected", "duplicate_account", "unavailable", "auth_error", "error"]);
const MAX_AGE_MS = 60 * 60 * 1000;
const BURN_CEILING = 100;

function canonicalProvider(provider) {
	const key = identifier(provider, "provider").toLowerCase();
	return CLAUDE_NAMES.has(key) ? "claude-code" : key;
}

function blocked(reason) {
	return { eligible: false, warning: false, activeAccount: null, availabilityVerified: false, reason: "quota_excluded:" + reason };
}

function isStale(entry, now) {
	if ((entry.stale != null && entry.stale !== false) || (entry.isStale != null && entry.isStale !== false)) return true;
	for (const field of ["expiresAt", "staleAt", "validUntil"]) {
		const expiry = parseTimestampMs(entry[field], "expiry");
		if (expiry !== null && expiry <= now) return true;
	}
	for (const field of ["updatedAt", "checkedAt", "lastCheckedAt", "observedAt", "fetchedAt", "generatedAt", "timestamp", "ts"]) {
		const time = parseTimestampMs(entry[field], "health");
		if (time !== null && (time > now || now - time >= MAX_AGE_MS)) return true;
	}
	return false;
}

function quotaReason(entry, maxBurnPct) {
	for (const key of ["quotaRemaining", "remainingPct"]) {
		if (entry[key] != null && (!Number.isFinite(entry[key]) || entry[key] <= 0)) return "quota_exhausted";
	}
	const ceiling = Math.min(maxBurnPct ?? BURN_CEILING, BURN_CEILING);
	for (const key of ["burn5hPct", "burn7dPct", "burnPct"]) {
		const burn = entry[key];
		if (burn == null) continue;
		if (!Number.isFinite(burn) || burn < 0) return "invalid_burn";
		if (burn >= ceiling) return "burn_pct_exceeded";
	}
	return null;
}

function accountReason(entry, now, opts) {
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return "unknown";
	if (entry.enabled !== undefined && entry.enabled !== true) return "disabled";
	if (isStale(entry, now)) return "stale";
	const status = typeof entry.status === "string" ? entry.status.trim().toLowerCase() : "";
	if (BLOCKED.has(status)) return status;
	if (!HEALTHY.has(status) && !TIMED.has(status)) return "unknown";
	const until = parseTimestampMs(entry.cooldownUntil, "cooldownUntil") || 0;
	const reset = Math.max(until, parseTimestampMs(entry.resetAt, "resetAt") || 0);
	if (until > now || ((entry.manualCooldown || TIMED.has(status)) && (!reset || reset > now))) return "cooldown";
	const reason = quotaReason(entry, opts.maxBurnPct);
	if (reason) return reason;
	if (status === "near_limit" && opts.excludeNearLimit) return "near_limit_excluded";
	return null;
}

function evaluateAccounts(ids, accounts, active, now, opts) {
	const reasons = [];
	let best = null;
	for (const id of ids) {
		if (identifier(id, "account") !== id) throw new InputError("Invalid account");
		const entry = accounts[id];
		if (opts.poolProvider && [entry?.provider, entry?.driver, entry?.pool].some(
			group => group != null && canonicalProvider(group) !== opts.poolProvider)) {
			reasons.push(id + "=foreign_provider");
			continue;
		}
		const reason = accountReason(entry, now, opts);
		if (reason) {
			reasons.push(id + "=" + reason);
			continue;
		}
		const warning = entry.status.trim().toLowerCase() === "near_limit";
		if (!best || (best.warning && !warning) || (best.warning === warning && id === active)) {
			best = { eligible: true, warning, activeAccount: id, availabilityVerified: true, reason: null };
		}
	}
	return best || blocked(reasons.join(",") || "empty_pool");
}

function matchingKey(map, provider) {
	const keys = Object.keys(map || {}).filter(key => canonicalProvider(key) === provider);
	if (keys.length > 1) throw new InputError("Ambiguous provider aliases");
	return keys[0];
}

function accountMatches(id, entry, name) {
	const group = entry?.pool ?? entry?.driver ?? entry?.provider;
	if (group != null) return canonicalProvider(group) === name;
	return canonicalProvider(id) === name || canonicalProvider(id.replace(/[_-]\d+$/, "")) === name;
}

function evaluateProviderHealth(provider, data, now = Date.now(), opts = {}) {
	const unverified = { eligible: true, warning: false, activeAccount: null, availabilityVerified: false, reason: null };
	if (!data) return unverified;
	if (isStale(data, now)) return blocked("stale");
	const name = canonicalProvider(provider);
	if (data.accounts != null && (typeof data.accounts !== "object" || Array.isArray(data.accounts))) {
		return blocked("invalid_accounts");
	}
	if (data.pools != null && (typeof data.pools !== "object" || Array.isArray(data.pools))) {
		return blocked("invalid_pool");
	}
	const accounts = data.accounts || null;
	const activeMap = data.active && typeof data.active === "object" && !Array.isArray(data.active) ? data.active : null;
	const active = activeMap?.[matchingKey(activeMap, name)];
	const map = data.providers || data;
	const key = matchingKey(map, name);
	if (key) {
		const reason = accountReason(map[key], now, opts);
		if (reason) return blocked(key + "=" + reason);
	}
	const poolOpts = { ...opts, poolProvider: name };
	const pool = matchingKey(data.pools, name);
	if (pool) {
		if (!Array.isArray(data.pools[pool])) return blocked("invalid_pool");
		return evaluateAccounts(data.pools[pool], accounts || {}, active, now, poolOpts);
	}
	if (accounts) {
		const matrixPools = opts.pools && typeof opts.pools === "object" && !Array.isArray(opts.pools) ? opts.pools : null;
		const matrixPool = matchingKey(matrixPools, name);
		if (matrixPool) {
			if (!Array.isArray(matrixPools[matrixPool])) return blocked("invalid_pool");
			return evaluateAccounts(matrixPools[matrixPool], accounts, active, now, poolOpts);
		}
		const ids = Object.keys(accounts).filter(id => accountMatches(id, accounts[id], name));
		if (ids.length) return evaluateAccounts(ids, accounts, active, now, poolOpts);
	}
	return key ? evaluateAccounts([key], map, null, now, opts) : unverified;
}

module.exports = { canonicalProvider, evaluateProviderHealth };
