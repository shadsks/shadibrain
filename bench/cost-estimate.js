#!/usr/bin/env node

// Converts the token counts in bench/results/latest.json into an estimated
// dollar cost per Claude Code session. Every figure it prints is an estimate.
//
// Usage: node bench/cost-estimate.js [--model claude-sonnet-5-5|claude-opus-5-5]
//                                    [--turns 100] [--discoveries 1]
//                                    [--history-tokens 20000] [--json]
//
// Price source: https://platform.claude.com/docs/en/about-claude/pricing
// (list prices, USD per million tokens, retrieved 2026-12-16).

const fs = require("fs");
const path = require("path");

const PRICE_SOURCE =
	"https://platform.claude.com/docs/en/about-claude/pricing (retrieved 2026-12-16)";

// USD per million tokens. cacheWrite = 5-minute cache write, cacheRead = cache hit.
const PRICES = {
	"claude-sonnet-5-5": {
		input: 2,
		cacheWrite: 2.5,
		cacheRead: 0.1,
		output: 10,
	},
	"claude-opus-5-5": { input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20 },
};

const DEFAULT_ASSUMPTIONS = {
	model: "claude-sonnet-5-5",
	turns: 100, // model requests per session, same as bench Track 2
	discoveries: 1, // full-repo discovery passes per session
	historyTokens: 20000, // session history compacted once per session
};

const PER_MILLION = 1e6;

function readMeasured(bench) {
	const t = bench.tracks;
	return {
		baselineContextTokens:
			t.contextBudget.profiles.unoptimizedBaseline.estTokens,
		standardContextTokens:
			t.contextBudget.profiles.shadibrainStandard.estTokens,
		mcpBaselineTokens: t.mcpProtocol.typicalMultiServerTokens,
		mcpShadibrainTokens: t.mcpProtocol.shadibrainSchemaTokens,
		naiveDiscoveryTokens: t.boosters.naiveReadEstTokens,
		packDiscoveryTokens: t.boosters.packEstTokens + t.boosters.queryEstTokens,
		evictorReductionPct: t.boosters.inProcess.evictorReductionPct,
	};
}

// Tokens removed per session, split by how they are billed.
function tokensSaved(measured, assumptions) {
	const prefixPerTurn =
		measured.baselineContextTokens -
		measured.standardContextTokens +
		(measured.mcpBaselineTokens - measured.mcpShadibrainTokens);
	const discovery =
		(measured.naiveDiscoveryTokens - measured.packDiscoveryTokens) *
		assumptions.discoveries;
	const evictor = Math.round(
		(assumptions.historyTokens * measured.evictorReductionPct) / 100,
	);
	return { prefixPerTurn, discovery, evictor };
}

// Cached case: the prefix is written to the cache once, then read on every later turn.
// Uncached case: the prefix is billed as normal input on every turn.
// Discovery and evictor savings are billed once as normal input in both cases.
function sessionCostUsd(saved, price, turns) {
	const once = ((saved.discovery + saved.evictor) * price.input) / PER_MILLION;
	const prefixCached =
		(saved.prefixPerTurn * (price.cacheWrite + (turns - 1) * price.cacheRead)) /
		PER_MILLION;
	const prefixUncached =
		(saved.prefixPerTurn * turns * price.input) / PER_MILLION;
	return {
		prefixCached,
		prefixUncached,
		once,
		totalCached: prefixCached + once,
		totalUncached: prefixUncached + once,
	};
}

function parseArgs(argv) {
	const out = { ...DEFAULT_ASSUMPTIONS, json: false };
	const numeric = {
		"--turns": "turns",
		"--discoveries": "discoveries",
		"--history-tokens": "historyTokens",
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--json") {
			out.json = true;
		} else if (arg === "--model") {
			out.model = argv[++i];
		} else if (numeric[arg]) {
			const value = Number(argv[++i]);
			if (!Number.isInteger(value) || value < 0) {
				throw new Error(`${arg} needs a whole number >= 0`);
			}
			out[numeric[arg]] = value;
		} else {
			throw new Error(`unknown argument: ${arg}`);
		}
	}
	if (!PRICES[out.model]) {
		throw new Error(
			`unknown model ${out.model}; use one of: ${Object.keys(PRICES).join(", ")}`,
		);
	}
	if (out.turns < 1) throw new Error("--turns must be at least 1");
	return out;
}

function usd(n) {
	return `$${n.toFixed(2)}`;
}

function main() {
	const args = parseArgs(process.argv.slice(2));
	const benchPath = path.join(__dirname, "results", "latest.json");
	const bench = JSON.parse(fs.readFileSync(benchPath, "utf8"));
	const measured = readMeasured(bench);
	const saved = tokensSaved(measured, args);
	const price = PRICES[args.model];
	const cost = sessionCostUsd(saved, price, args.turns);

	if (args.json) {
		const { json: _json, ...assumptions } = args;
		console.log(
			JSON.stringify(
				{
					priceSource: PRICE_SOURCE,
					assumptions,
					price,
					measured,
					saved,
					cost,
				},
				null,
				2,
			),
		);
		return;
	}

	console.log("shadibrain cost estimate (estimate, not a bill)");
	console.log(`Prices: ${PRICE_SOURCE}`);
	console.log(
		`Model ${args.model}: input $${price.input}, cache write $${price.cacheWrite}, cache read $${price.cacheRead} per MTok`,
	);
	console.log("Assumptions:");
	console.log(`  ${args.turns} model requests per session`);
	console.log(
		`  ${args.discoveries} full-repo discovery pass per session (naive read vs pack + query)`,
	);
	console.log(
		`  ${args.historyTokens} history tokens compacted once per session by the context evictor`,
	);
	console.log("  Output tokens unchanged, so they are not counted");
	console.log(
		`Measured inputs (bench/results/latest.json, ${bench.meta.timestamp}):`,
	);
	console.log(
		`  Always-loaded context: ${measured.baselineContextTokens} -> ${measured.standardContextTokens} tokens per request`,
	);
	console.log(
		`  MCP tool schemas: ${measured.mcpBaselineTokens} (reference 48-tool stack) -> ${measured.mcpShadibrainTokens} tokens per request`,
	);
	console.log(
		`  Discovery: ${measured.naiveDiscoveryTokens} -> ${measured.packDiscoveryTokens} tokens per pass`,
	);
	console.log(
		`  Context evictor: ${measured.evictorReductionPct}% smaller packet`,
	);
	console.log("Tokens saved per session:");
	console.log(
		`  Prefix: ${saved.prefixPerTurn} per request x ${args.turns} requests`,
	);
	console.log(
		`  Discovery: ${saved.discovery}, evictor: ${saved.evictor} (billed once)`,
	);
	console.log("Estimated savings per session:");
	console.log(
		`  With prompt caching:    ${usd(cost.totalCached)} (prefix ${usd(cost.prefixCached)} + once ${usd(cost.once)})`,
	);
	console.log(
		`  Without prompt caching: ${usd(cost.totalUncached)} (prefix ${usd(cost.prefixUncached)} + once ${usd(cost.once)})`,
	);
}

if (require.main === module) {
	try {
		main();
	} catch (err) {
		console.error(`cost-estimate: ${err.message}`);
		process.exit(1);
	}
}

module.exports = {
	PRICES,
	PRICE_SOURCE,
	DEFAULT_ASSUMPTIONS,
	readMeasured,
	tokensSaved,
	sessionCostUsd,
	parseArgs,
};
