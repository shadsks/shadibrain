const {
	InputError, identifier, resolvePath, parseFiniteNumber, parseTimestampMs, hashProjectIdentifier,
	readText, appendRecord, sanitizeJsonObject,
} = require("./outcomes-io");
const { loadMatrix } = require("./outcomes-config");
const { canonicalProvider } = require("./outcomes-health");

const DEFAULT_MIN_EVIDENCE = 5;
const PRIOR_SUCCESS = 0.7;
const PRIOR_WEIGHT = 2.0;
const SAFE_HASH_RE = /^[a-f0-9]{12}$/;
const OUTCOME_RECORD_KEYS = new Set([
	"v",
	"ts",
	"route",
	"provider",
	"model",
	"level",
	"verifiedSuccess",
	"reviewFindings",
	"reworkCount",
	"costUsd",
	"tokensIn",
	"tokensOut",
	"tokens",
	"durationMs",
	"projectHash",
]);

function candidateOutcomeKey(provider, model, level) {
	return canonicalProvider(provider) + "/" + model.toLowerCase() + "#" + (level || "").toLowerCase();
}

function sanitizeOutcomeRecord(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new InputError("Invalid outcome record");
	if (Object.keys(raw).some(key => !OUTCOME_RECORD_KEYS.has(key))) throw new InputError("Disallowed outcome field");
	if (raw.v !== undefined && raw.v !== 1) throw new InputError("Unsupported record version");
	if (typeof raw.verifiedSuccess !== "boolean") throw new InputError("Outcome requires explicit boolean verifiedSuccess");
	if (raw.projectHash != null && (typeof raw.projectHash !== "string" || !SAFE_HASH_RE.test(raw.projectHash))) {
		throw new InputError("Invalid projectHash");
	}
	return {
		v: 1,
		ts: new Date(parseTimestampMs(raw.ts, "ts") ?? Date.now()).toISOString(),
		route: identifier(raw.route, "route"),
		provider: identifier(raw.provider, "provider"),
		model: identifier(raw.model, "model", true),
		level: raw.level == null || raw.level === "" ? null : identifier(raw.level, "level"),
		verifiedSuccess: raw.verifiedSuccess,
		...validateMetrics(raw),
		projectHash: raw.projectHash ?? null,
	};
}

function validateMetrics(raw) {
	const reworkCount =
		raw.reworkCount === undefined || raw.reworkCount === null
			? 0
			: parseFiniteNumber(raw.reworkCount, "reworkCount", { min: 0, max: 100, integer: true });
	const costUsd = parseFiniteNumber(raw.costUsd, "costUsd", { min: 0, max: 1000 });
	const tokensIn = parseFiniteNumber(raw.tokensIn, "tokensIn", { min: 0, max: 100_000_000, integer: true });
	const tokensOut = parseFiniteNumber(raw.tokensOut, "tokensOut", { min: 0, max: 100_000_000, integer: true });
	const explicitTokens = parseFiniteNumber(raw.tokens, "tokens", { min: 0, max: 100_000_000, integer: true });
	const tokens =
		explicitTokens !== null
			? explicitTokens
			: tokensIn !== null || tokensOut !== null
				? (tokensIn || 0) + (tokensOut || 0)
				: null;
	const durationMs = parseFiniteNumber(raw.durationMs, "durationMs", {
		min: 0,
		max: 86_400_000,
		integer: true,
	});
	if (tokens > 100_000_000) throw new InputError("Invalid total tokens");
	const findings = parseFiniteNumber(raw.reviewFindings, "reviewFindings", { max: 10000, integer: true });
	return { ...(findings === null ? {} : { reviewFindings: findings }), reworkCount, costUsd, tokensIn, tokensOut, tokens, durationMs };
}

function recordOutcome(opts = {}) {
	const rawPath = (opts.outcomesPath || process.env.SHADIBRAIN_OUTCOMES_FILE || "").trim();
	if (!rawPath) {
		throw new InputError("Missing required --outcomes <path> (or SHADIBRAIN_OUTCOMES_FILE) for opt-in record");
	}
	const filePath = resolvePath(rawPath);

	if (opts.matrixPath) {
		const { data: matrix } = loadMatrix(opts.matrixPath);
		if (!matrix.routes[String(opts.route || "").trim()]) {
			throw new InputError("Unknown route");
		}
	}

	const projectHash = hashProjectIdentifier(opts.projectDir, opts.projectId);
	const record = sanitizeOutcomeRecord({
		v: 1,
		ts: opts.ts ?? new Date().toISOString(),
		route: opts.route,
		provider: opts.provider,
		model: opts.model,
		level: opts.level,
		verifiedSuccess: opts.verifiedSuccess,
		reviewFindings: opts.reviewFindings,
		reworkCount: opts.reworkCount ?? 0,
		costUsd: opts.costUsd,
		tokensIn: opts.tokensIn,
		tokensOut: opts.tokensOut,
		tokens: opts.tokens,
		durationMs: opts.durationMs,
		projectHash,
	});
	appendRecord(filePath, record);
	return { filePath, record };
}

function loadOutcomes(filePath, { route = null, projectHash = null } = {}) {
	const resolved = resolvePath(filePath);
	const lines = (readText(resolved) || "").split(/\r?\n/);
	const records = [];
	let skippedLines = 0;
	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const rec = sanitizeOutcomeRecord(sanitizeJsonObject(JSON.parse(trimmed)));
			if (route && rec.route !== route) continue;
			if (projectHash && rec.projectHash !== projectHash) continue;
			records.push(rec);
		} catch (err) {
			if (!(err instanceof SyntaxError || err instanceof InputError || err instanceof RangeError)) throw err;
			skippedLines += 1;
		}
	}
	return { filePath: resolved, records, skippedLines };
}

// Assign legacy records only where the chain identifies a single effort.
function uniqueLevels(chain) {
	const levels = new Map();
	for (const item of chain) {
		const key = candidateOutcomeKey(item.provider, item.model);
		const level = item.level.toLowerCase();
		if (!levels.has(key)) levels.set(key, level);
		else if (levels.get(key) !== level) levels.set(key, null);
	}
	return levels;
}

function aggregateOutcomes(records, chain = []) {
	const levels = uniqueLevels(chain);
	const map = Object.create(null);
	for (const rec of records) {
		const level = rec.level ?? levels.get(candidateOutcomeKey(rec.provider, rec.model)) ?? null;
		const key = candidateOutcomeKey(rec.provider, rec.model, level);
		if (!map[key]) {
			map[key] = {
				provider: rec.provider,
				model: rec.model,
				level,
				samples: 0,
				successes: 0,
				totalFindings: 0, findingsCount: 0,
				totalRework: 0,
				costSum: 0,
				costCount: 0,
				tokensSum: 0,
				tokensCount: 0,
				durationSum: 0,
				durationCount: 0,
			};
		}
		const b = map[key];
		b.samples += 1;
		if (rec.reviewFindings != null) {
			b.totalFindings += rec.reviewFindings;
			b.findingsCount += 1;
		}
		if (rec.verifiedSuccess === true) b.successes += 1;
		b.totalRework += rec.reworkCount || 0;
		if (rec.costUsd !== null) {
			b.costSum += rec.costUsd;
			b.costCount += 1;
		}
		if (rec.tokens !== null) {
			b.tokensSum += rec.tokens;
			b.tokensCount += 1;
		}
		if (rec.durationMs !== null) {
			b.durationSum += rec.durationMs;
			b.durationCount += 1;
		}
	}
	return map;
}

function round4(n) {
	return Math.round(n * 10000) / 10000;
}

function computeEvidenceMetrics(agg, minEvidence, maxCostUsd) {
	if (!agg || agg.samples === 0) {
		return {
			samples: 0,
			evidenceMet: false,
			verifiedSuccessRate: null,
			avgRework: null,
			avgReviewFindings: null, reviewCoverage: 0, costCoverage: 0, costPerVerifiedSuccessUsd: null,
			avgCostUsd: null,
			avgTokens: null,
			avgDurationMs: null,
			score: null,
		};
	}
	const verifiedSuccessRate = round4(agg.successes / agg.samples);
	const avgRework = round4(agg.totalRework / agg.samples);
	const avgCostUsd = agg.costCount > 0 ? round4(agg.costSum / agg.costCount) : null;
	const avgTokens = agg.tokensCount > 0 ? Math.round(agg.tokensSum / agg.tokensCount) : null;
	const avgDurationMs = agg.durationCount > 0 ? Math.round(agg.durationSum / agg.durationCount) : null;
	const evidenceMet = agg.samples >= minEvidence;

	const avgReviewFindings = agg.findingsCount ? round4(agg.totalFindings / agg.findingsCount) : null;
	const reviewCoverage = round4(agg.findingsCount / agg.samples);
	const costCoverage = round4(agg.costCount / agg.samples);
	const unitCost = agg.costCount === agg.samples && agg.successes ? agg.costSum / agg.successes : null;
	const costPerVerifiedSuccessUsd = unitCost === null ? null : Number(unitCost.toPrecision(12));
	const evidence = { avgReviewFindings, reviewCoverage, costCoverage, costPerVerifiedSuccessUsd, samples: agg.samples, evidenceMet, verifiedSuccessRate, avgRework, avgCostUsd, avgTokens, avgDurationMs };
	if (!evidenceMet) return { ...evidence, score: null };

	const smoothedSuccess = (agg.successes + PRIOR_WEIGHT * PRIOR_SUCCESS) / (agg.samples + PRIOR_WEIGHT);
	const reworkPenalty = Math.min(0.35, avgRework * 0.12);
	const reviewPenalty = Math.min(0.12, (avgReviewFindings ?? 0) * 0.04);
	const costPenalty = unitCost === null ? 0.12 : 0.12 * unitCost / (2 + unitCost);
	const tokenPenalty = avgTokens !== null ? Math.min(0.08, (avgTokens / 100000) * 0.04) : 0;
	const timePenalty = avgDurationMs !== null ? Math.min(0.08, (avgDurationMs / 120000) * 0.04) : 0;
	const budgetPenalty = maxCostUsd !== null && (agg.costCount !== agg.samples || avgCostUsd > maxCostUsd) ? 0.1 : 0;
	const adjusted = smoothedSuccess - reviewPenalty - reworkPenalty - costPenalty - tokenPenalty - timePenalty - budgetPenalty;
	// A perfect measured run stays above the unknown prior, retaining cost ordering.
	const score = round4(agg.successes === agg.samples && adjusted < 0.75
		? PRIOR_SUCCESS + (adjusted / 0.75) * (0.75 - PRIOR_SUCCESS)
		: adjusted);
	return { ...evidence, score };
}

function summarizeOutcomes(opts = {}) {
	const rawPath = (opts.outcomesPath || process.env.SHADIBRAIN_OUTCOMES_FILE || "").trim();
	if (!rawPath) throw new InputError("Missing required --outcomes <path>");
	const projectHash = opts.projectScope
		? hashProjectIdentifier(opts.projectDir, opts.projectId)
		: null;
	const { filePath, records, skippedLines } = loadOutcomes(rawPath, {
		route: opts.route || null,
		projectHash,
	});
	const byRoute = Object.create(null);
	for (const rec of records) {
		if (!byRoute[rec.route]) byRoute[rec.route] = [];
		byRoute[rec.route].push(rec);
	}
	const routes = Object.create(null);
	for (const rName of Object.keys(byRoute).sort()) {
		const agg = aggregateOutcomes(byRoute[rName]);
		routes[rName] = Object.keys(agg)
			.sort()
			.map((k) => {
				const b = agg[k];
				return {
					provider: b.provider,
					model: b.model,
					level: b.level,
					...computeEvidenceMetrics(b, DEFAULT_MIN_EVIDENCE, null),
				};
			});
	}
	return { filePath, totalRecords: records.length, skippedLines, routes };
}

module.exports = {
	DEFAULT_MIN_EVIDENCE, PRIOR_SUCCESS, aggregateOutcomes, candidateOutcomeKey, computeEvidenceMetrics,
	sanitizeOutcomeRecord, recordOutcome, loadOutcomes, summarizeOutcomes,
};
