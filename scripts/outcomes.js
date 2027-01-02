#!/usr/bin/env node

// Advisory route CLI with opt-in local sanitized outcomes recording and ranking.
// Node builtins only. Read-only against route-matrix, health, and project prefs.
// No model calls, no autonomous policy edits, no raw prompts.

const { InputError, identifier, resolvePath, parseTimestampMs, parseFiniteNumber, hashProjectIdentifier } = require("./outcomes-io");
const { loadHealth, loadMatrix, loadPrefs, normalizeCandidate, validateStringArray } = require("./outcomes-config");
const { canonicalProvider, evaluateProviderHealth } = require("./outcomes-health");
const {
	DEFAULT_MIN_EVIDENCE, PRIOR_SUCCESS, aggregateOutcomes, candidateOutcomeKey, computeEvidenceMetrics,
	loadOutcomes, recordOutcome, sanitizeOutcomeRecord, summarizeOutcomes,
} = require("./outcomes-records");

function splitCsv(raw) {
	if (!raw) return [];
	return String(raw)
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
}

function matchesModelToken(candidate, token) {
	const model = candidate.model.toLowerCase();
	const norm = token.toLowerCase();
	if (norm === model) return true;
	const split = norm.search(/[/:]/);
	return split > 0 && norm.slice(split + 1) === model &&
		canonicalProvider(norm.slice(0, split)) === canonicalProvider(candidate.provider);
}

function matchesToken(candidate, token) {
	return matchesModelToken(candidate, token) ||
		(!/[/:]/.test(token) && canonicalProvider(token) === canonicalProvider(candidate.provider));
}

function resolveOutcomesInput(opts, prefs) {
	if (opts.noOutcomes === true) return { enabled: false, filePath: null };
	if (opts.outcomesPath) return { enabled: true, filePath: resolvePath(opts.outcomesPath) };
	const envFile = (process.env.SHADIBRAIN_OUTCOMES_FILE || "").trim();
	const envOptIn = process.env.SHADIBRAIN_OUTCOMES_ENABLED === "1";
	if (envFile && (envOptIn || prefs?.allowOutcomeRanking)) {
		return { enabled: true, filePath: resolvePath(envFile) };
	}
	return { enabled: false, filePath: null };
}

function exclusion(cand, ctx) {
	if (ctx.provider && canonicalProvider(cand.provider) !== ctx.provider) return "provider_not_requested";
	if (!cand.enabled) return "disabled_in_matrix";
	if (ctx.disabledProviders.includes(canonicalProvider(cand.provider))) return "disabled_by_pref";
	const matches = token => matchesModelToken(cand, token);
	if (ctx.disabledModels.some(matches)) return "disabled_by_pref";
	if (ctx.allowlists.some(list => list?.length && !list.some(matches))) return "model_not_enabled";
	if (ctx.unavailableList.some(token => matchesToken(cand, token))) return "marked_unavailable";
	return null;
}

function filterRouteCandidates(chain, ctx) {
	const eligible = [];
	const excluded = [];
	for (const cand of chain) {
		const reason = exclusion(cand, ctx);
		const healthCheck = reason ? null : evaluateProviderHealth(cand.provider, ctx.healthData, ctx.nowMs, ctx);
		if (reason || !healthCheck.eligible) {
			excluded.push({ ...cand, reason: reason || healthCheck.reason });
			continue;
		}
		const isPin = ctx.pinToken && matchesModelToken(cand, ctx.pinToken);
		const preferIndex = ctx.preferTokens.findIndex((tok) => matchesModelToken(cand, tok));
		const metrics = computeEvidenceMetrics(
			ctx.aggMap[candidateOutcomeKey(cand.provider, cand.model, cand.level)],
			ctx.minEvidence,
			ctx.maxCostUsd,
		);
		eligible.push({
			...cand,
			activeAccount: healthCheck.activeAccount,
			availabilityVerified: healthCheck.availabilityVerified,
			quotaWarning: healthCheck.warning,
			prefTier: isPin ? 0 : preferIndex >= 0 ? 1 : 2,
			preferIndex: preferIndex >= 0 ? preferIndex : Infinity,
			prefMatch: isPin ? "pin" : preferIndex >= 0 ? "prefer" : null,
			metrics,
		});
	}

	return { eligible, excluded };
}

function explainPin(token, ranked, excluded) {
	if (!token || ranked[0]?.prefMatch === "pin") return null;
	if (ranked.some(c => c.prefMatch === "pin")) return "pinned model has unverified availability";
	const reasons = excluded.filter(c => matchesModelToken(c, token)).map(c => c.reason);
	return reasons.length ? "pinned model excluded (" + reasons.join(", ") + ")" : "pinned model not present in route chain";
}

function rankEligibleCandidates(eligible, outcomesEnabled) {
	const coldStart = !(outcomesEnabled && eligible.some((c) => c.metrics.evidenceMet));
	const sorted = eligible.slice().sort((a, b) => {
		if (a.availabilityVerified !== b.availabilityVerified) return a.availabilityVerified ? -1 : 1;
		if (a.prefTier !== b.prefTier) return a.prefTier - b.prefTier;
		if (a.prefTier === 1 && a.preferIndex !== b.preferIndex) return a.preferIndex - b.preferIndex;
		if (!coldStart) {
			const scoreA = a.metrics.evidenceMet ? a.metrics.score : PRIOR_SUCCESS;
			const scoreB = b.metrics.evidenceMet ? b.metrics.score : PRIOR_SUCCESS;
			if (Math.abs(scoreA - scoreB) > 1e-9) return scoreB - scoreA;
		}
		return a.matrixIndex - b.matrixIndex;
	});

	const ranked = sorted.map((cand, index) => rankEntry(cand, index, coldStart));
	return { coldStart, ranked };
}

function rankEntry(cand, index, coldStart) {
	const { score: measured, ...evidence } = cand.metrics;
	const { metrics, prefTier, preferIndex, enabled, ...entry } = cand;
	let reason = evidence.evidenceMet ? "empirical_outcome_score" : "cold_start_prior_unproven";
	if (coldStart) reason = "matrix_order_cold_start";
	if (cand.prefMatch) reason = "project_pref_" + cand.prefMatch;
	return { rank: index + 1, ...entry, evidence, score: coldStart ? null : measured ?? PRIOR_SUCCESS, reason };
}

function routeContext(opts, prefs, routePrefs) {

	const minEvidence =
		opts.minEvidence !== undefined && opts.minEvidence !== null
			? parseFiniteNumber(opts.minEvidence, "min-evidence", { min: 1, max: 1000, integer: true })
			: (prefs?.minEvidence ?? DEFAULT_MIN_EVIDENCE);
	const excludeNearLimit = opts.excludeNearLimit === true || Boolean(prefs?.excludeNearLimit);
	const maxBurnPct =
		opts.maxBurnPct !== undefined && opts.maxBurnPct !== null
			? parseFiniteNumber(opts.maxBurnPct, "max-burn-pct", { min: 1, max: 1000 })
			: (prefs?.maxBurnPct ?? null);

	return {
		provider: opts.provider == null ? null : canonicalProvider(identifier(opts.provider, "provider")),
		minEvidence, excludeNearLimit, maxBurnPct,
		maxCostUsd: routePrefs?.maxCostUsd ?? null,
		allowlists: [prefs?.enabledModels, routePrefs?.enabledModels, validateStringArray(opts.enabledModels, "enabled models")],
		disabledProviders: [...(prefs?.disabledProviders || []), ...(routePrefs?.disabledProviders || [])].map(canonicalProvider),
		disabledModels: [...(prefs?.disabledModels || []), ...(routePrefs?.disabledModels || [])],
		unavailableList: validateStringArray(opts.unavailable, "unavailable"),
		pinToken: routePrefs?.pin || null,
		preferTokens: routePrefs?.prefer || [],
	};
}

function adviseRoute(opts = {}) {
	const routeName = identifier(opts.route, "route");
	const nowMs = parseTimestampMs(opts.now, "now") ?? Date.now();
	const { filePath: matrixPath, data: matrix } = loadMatrix(opts.matrixPath);
	const routeDef = matrix.routes[routeName];
	if (!routeDef) throw new InputError("Unknown route");
	const chain = routeDef.chain.map(normalizeCandidate);

	const { filePath: healthPath, data: healthData } = loadHealth(opts.healthPath, opts.noHealth === true);
	const { filePath: prefsPath, data: prefs } = loadPrefs(opts.prefsPath, opts.projectDir);

	const routePrefs = prefs?.routes?.[routeName] || null;
	const outcomesCfg = resolveOutcomesInput(opts, prefs);
	const projectHash = opts.projectScope
		? hashProjectIdentifier(opts.projectDir, opts.projectId)
		: null;
	const loadedOutcomes =
		outcomesCfg.enabled && outcomesCfg.filePath
			? loadOutcomes(outcomesCfg.filePath, { route: routeName, projectHash })
			: { filePath: null, records: [], skippedLines: 0 };

	const ctx = routeContext(opts, prefs, routePrefs);
	const { eligible, excluded } = filterRouteCandidates(chain, {
		...ctx, pools: matrix.pools || null, healthData, nowMs, aggMap: aggregateOutcomes(loadedOutcomes.records, chain),
	});
	const { coldStart, ranked } = rankEligibleCandidates(eligible, outcomesCfg.enabled);
	const recommended = ranked.length > 0 ? ranked[0] : null;
	return {
		version: 1,
		advisoryOnly: true,
		route: routeName,
		when: routeDef.when || null,
		matrixPath,
		healthPath,
		prefsPath,
		outcomesPath: loadedOutcomes.filePath,
		outcomesOptIn: outcomesCfg.enabled,
		minEvidence: ctx.minEvidence,
		coldStart,
		skippedOutcomeLines: loadedOutcomes.skippedLines,
		fallbackUsed: recommended ? recommended.matrixIndex > 0 : false,
		allExcluded: recommended === null,
		pinFallbackReason: explainPin(ctx.pinToken, ranked, excluded),
		recommended,
		ranked,
		excluded,
	};
}

const multiFlags = new Set(["enabled-models", "unavailable"]);
const valueFlags = new Set([
	"route",
	"matrix",
	"health",
	"prefs",
	"project",
	"project-id",
	"outcomes",
	"enabled-models",
	"unavailable",
	"max-burn-pct",
	"min-evidence",
	"now",
	"provider",
	"model",
	"level",
	"review-findings",
	"rework",
	"cost-usd",
	"tokens-in",
	"tokens-out",
	"tokens",
	"duration-ms",
	"ts",
]);
const boolFlags = new Set([
	"json",
	"no-health",
	"no-outcomes",
	"exclude-near-limit",
	"project-scope",
	"verified-success",
	"failed",
	"help",
]);

function parseCliArgs(argv) {
	const args = argv.slice();
	if (args.length === 0 || args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
		return { command: "help", flags: Object.create(null) };
	}
	const command = args.shift();
	const flags = Object.create(null);

	while (args.length > 0) {
		const raw = args.shift();
		if (!raw.startsWith("--")) {
			throw new InputError("Unexpected positional argument");
		}
		const eqIdx = raw.indexOf("=");
		const key = eqIdx >= 0 ? raw.slice(2, eqIdx) : raw.slice(2);
		const inlineVal = eqIdx >= 0 ? raw.slice(eqIdx + 1) : undefined;

		if (boolFlags.has(key)) {
			if (inlineVal !== undefined) {
				if (inlineVal !== "true" && inlineVal !== "false") {
					throw new InputError(`Flag --${key} expects true or false`);
				}
				flags[key] = inlineVal === "true";
			} else {
				flags[key] = true;
			}
			continue;
		}
		if (valueFlags.has(key)) {
			const val = inlineVal !== undefined ? inlineVal : args.shift();
			if (val === undefined || (inlineVal === undefined && val.startsWith("--"))) {
				throw new InputError(`Flag --${key} requires a value`);
			}
			flags[key] = multiFlags.has(key) ? (flags[key] || []).concat(splitCsv(val)) : val;
			continue;
		}
		throw new InputError("Unknown or disallowed flag");
	}
	return { command, flags };
}

function formatHelp() {
	return [
		"Advisory Route & Outcomes CLI (manual, read-only against route configs)",
		"",
		"Usage:",
		"  node outcomes.js advise|rank --route <name> [options]",
		"  node outcomes.js record --outcomes <path> --route <name> --provider <p> --model <m> (--verified-success | --failed) [options]",
		"  node outcomes.js stats --outcomes <path> [--route <name>] [--json]",
		"  node outcomes.js routes [--matrix <path>] [--json]",
		"",
		"Advise options:",
		"  --route <name>            Route name from route-matrix.json",
		"  --matrix <path>           Path to route-matrix.json",
		"  --health <path>           Path to account-health.json or provider health JSON",
		"  --no-health               Disable health file lookup",
		"  --prefs <path>            Path to project route-prefs.json",
		"  --project <dir>           Project dir (reads .shadibrain/route-prefs.json; hashed for scoping)",
		"  --project-id <id>         Logical project id (hashed before matching/storing)",
		"  --project-scope           Filter outcomes to hashed project id",
		"  --outcomes <path>         Opt-in sanitized outcomes JSONL file",
		"  --no-outcomes             Disable empirical ranking (force cold-start order)",
		"  --min-evidence <int>      Minimum samples per candidate before empirical ranking (default 5)",
		"  --enabled-models <csv>    Allowlist of provider/model or model",
		"  --provider <id>           Restrict advice to this provider",
		"  --unavailable <csv>       Unavailable providers or provider/model",
		"  --exclude-near-limit      Exclude NEAR_LIMIT accounts",
		"  --max-burn-pct <num>      Exclude accounts at or above burn %",
		"  --now <iso-or-ms>         Reference timestamp for cooldown expiry",
		"  --json                    Emit JSON output",
		"",
		"Record options (sanitized metadata only, no raw prompts):",
		"  --verified-success        Mark run as verified pass",
		"  --failed                  Mark run as failed",
		"  --level <name>            Optional reasoning/effort level",
		"  --review-findings <int>   Observed review finding count",
		"  --rework <int>            Rework loops count (default 0)",
		"  --cost-usd <num>          Optional run cost in USD",
		"  --tokens <int>            Optional total tokens (or --tokens-in / --tokens-out)",
		"  --duration-ms <int>       Optional duration in milliseconds",
		"  --ts <iso>                Optional ISO-8601 timestamp",
	].join("\n");
}

function formatAdviseText(res) {
	const lines = [`Route: ${res.route} (${res.coldStart ? "cold-start" : "empirical"})`];
	if (res.skippedOutcomeLines) lines.push(`Warning: skipped ${res.skippedOutcomeLines} invalid outcome lines`);
	if (res.recommended) {
		const r = res.recommended;
		const acct = r.activeAccount ? ` account=${r.activeAccount}` : "";
		lines.push(
			`Recommended: ${r.provider}/${r.model} (level=${r.level}${acct}, availability=${r.availabilityVerified ? "verified" : "unverified"}, fallback=${res.fallbackUsed})`,
		);
	} else {
		lines.push("Recommended: none (all candidates excluded)");
	}
	if (res.pinFallbackReason) lines.push(`Note: ${res.pinFallbackReason}`);
	for (const c of res.ranked) {
		const scoreTxt = c.score !== null ? ` score=${c.score}` : "";
		const nTxt = c.evidence.samples > 0 ? ` n=${c.evidence.samples}` : "";
		lines.push(`  #${c.rank} ${c.provider}/${c.model} level=${c.level} availability=${c.availabilityVerified ? "verified" : "unverified"}${scoreTxt}${nTxt} [${c.reason}]`);
	}
	for (const e of res.excluded) {
		lines.push(`  x  ${e.provider}/${e.model} [${e.reason}]`);
	}
	return lines.join("\n");
}

function resolveVerifiedFlag(flags) {
	const hasSucc = flags["verified-success"] === true;
	const hasFail = flags.failed === true;
	if (hasSucc && hasFail) {
		throw new InputError("Pass either --verified-success or --failed, not both");
	}
	if (!hasSucc && !hasFail) {
		throw new InputError("Missing outcome status: pass --verified-success or --failed");
	}
	return hasSucc;
}

function runCommand(command, flags) {
	if (command === "help" || flags.help) return formatHelp();
	if (command === "advise" || command === "rank") {
		const result = adviseRoute({
			provider: flags.provider,
			route: flags.route,
			matrixPath: flags.matrix,
			healthPath: flags.health,
			noHealth: flags["no-health"] === true,
			prefsPath: flags.prefs,
			projectDir: flags.project,
			projectId: flags["project-id"],
			projectScope: flags["project-scope"] === true,
			outcomesPath: flags.outcomes,
			noOutcomes: flags["no-outcomes"] === true,
			minEvidence: flags["min-evidence"],
			enabledModels: flags["enabled-models"] || [],
			unavailable: flags.unavailable || [],
			excludeNearLimit: flags["exclude-near-limit"] === true,
			maxBurnPct: flags["max-burn-pct"],
			now: flags.now,
		});
		return flags.json ? JSON.stringify(result, null, 2) : formatAdviseText(result);
	}
	if (command === "record") {
		const { filePath, record } = recordOutcome({
			outcomesPath: flags.outcomes,
			matrixPath: flags.matrix,
			route: flags.route,
			provider: flags.provider,
			model: flags.model,
			level: flags.level,
			verifiedSuccess: resolveVerifiedFlag(flags),
			reviewFindings: flags["review-findings"],
			reworkCount: flags.rework,
			costUsd: flags["cost-usd"],
			tokensIn: flags["tokens-in"],
			tokensOut: flags["tokens-out"],
			tokens: flags.tokens,
			durationMs: flags["duration-ms"],
			projectDir: flags.project,
			projectId: flags["project-id"],
			ts: flags.ts,
		});
		return flags.json
			? JSON.stringify(record, null, 2)
			: `Recorded sanitized outcome to ${filePath}: ${record.route} ${record.provider}/${record.model} verifiedSuccess=${record.verifiedSuccess}`;
	}
	return runSummaryCommand(command, flags);
}

function runSummaryCommand(command, flags) {
	if (command === "stats") {
		const summary = summarizeOutcomes({
			outcomesPath: flags.outcomes,
			route: flags.route,
			projectDir: flags.project,
			projectId: flags["project-id"],
			projectScope: flags["project-scope"] === true,
		});
		return flags.json
			? JSON.stringify(summary, null, 2)
			: `Outcomes: ${summary.totalRecords} records (skipped ${summary.skippedLines}) in ${summary.filePath}`;
	}
	if (command === "routes") {
		const { filePath, data } = loadMatrix(flags.matrix);
		const summary = Object.keys(data.routes).map((name) => ({
			route: name,
			when: data.routes[name].when || null,
			chainLength: data.routes[name].chain.length,
		}));
		return flags.json
			? JSON.stringify({ matrixPath: filePath, routes: summary }, null, 2)
			: summary.map((r) => `${r.route} (${r.chainLength}): ${r.when || ""}`).join("\n");
	}
	throw new InputError("Unknown command. Use advise, rank, record, routes, stats, or --help");
}

function main(argv = process.argv.slice(2)) {
	try {
		const { command, flags } = parseCliArgs(argv);
		process.stdout.write(`${runCommand(command, flags)}\n`);
		return 0;
	} catch (err) {
		process.stderr.write(`outcomes error: ${err instanceof InputError ? err.message : "Invalid input or file access failed"}\n`);
		return 1;
	}
}

if (require.main === module) {
	process.exitCode = main();
}

module.exports = {
	adviseRoute,
	computeEvidenceMetrics,
	evaluateProviderHealth,
	hashProjectIdentifier,
	loadHealth,
	loadMatrix,
	loadOutcomes,
	loadPrefs,
	parseCliArgs,
	recordOutcome,
	sanitizeOutcomeRecord,
	summarizeOutcomes,
	main,
};
