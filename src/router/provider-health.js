// ShadiBrain Secret-Free Provider Health & Quota-Shield Failover Tracker (zero deps).
// Tracks cooldowns and jittered exponential backoff for 429 / 5xx errors without storing credentials.

const BASE_COOLDOWN_MS = 30000;
const MAX_COOLDOWN_MS = 30 * 60 * 1000;

class ProviderHealthTracker {
	constructor() {
		this.state = new Map();
	}

	recordSuccess(providerId) {
		this.state.set(providerId, {
			status: "healthy",
			failures: 0,
			cooldownUntil: 0,
		});
	}

	recordFailure(providerId, { statusCode = 500, nowMs = Date.now(), jitter = 0 } = {}) {
		const prev = this.state.get(providerId) || { failures: 0 };
		const failures = prev.failures + 1;
		const mult = statusCode === 429 ? 2 : 1;
		const delay = Math.min(
			MAX_COOLDOWN_MS,
			BASE_COOLDOWN_MS * mult * 2 ** Math.min(failures - 1, 6),
		);
		const jittered = Math.round(delay * (1 + Math.max(0, Math.min(0.25, jitter))));
		this.state.set(providerId, {
			status: statusCode === 429 ? "quota_exhausted" : "degraded",
			failures,
			cooldownUntil: nowMs + jittered,
		});
		return this.state.get(providerId);
	}

	isHealthy(providerId, nowMs = Date.now()) {
		const rec = this.state.get(providerId);
		if (!rec) return true;
		return rec.status === "healthy" || nowMs >= rec.cooldownUntil;
	}

	selectFirstHealthy(chain, nowMs = Date.now()) {
		for (const item of chain || []) {
			const id = typeof item === "string" ? item : item.provider;
			if (this.isHealthy(id, nowMs)) return item;
		}
		return null;
	}
}

module.exports = { BASE_COOLDOWN_MS, MAX_COOLDOWN_MS, ProviderHealthTracker };
