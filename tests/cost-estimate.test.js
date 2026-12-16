// Arithmetic tests for bench/cost-estimate.js: known answers on fixed inputs,
// plus argument validation. Prices are passed in, so these do not depend on
// the live price table or on bench/results/latest.json.
const test = require("node:test");
const assert = require("node:assert/strict");

const {
	PRICES,
	readMeasured,
	tokensSaved,
	sessionCostUsd,
	parseArgs,
} = require("../bench/cost-estimate");

const BENCH = {
	tracks: {
		contextBudget: {
			profiles: {
				unoptimizedBaseline: { estTokens: 1000 },
				shadibrainStandard: { estTokens: 100 },
			},
		},
		mcpProtocol: { shadibrainSchemaTokens: 200 },
		boosters: {
			naiveReadEstTokens: 10000,
			packEstTokens: 80,
			queryEstTokens: 20,
			inProcess: { evictorReductionPct: 50 },
		},
	},
};

const PRICE = { input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10 };
const close = (actual, expected) =>
	assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);

test("tokensSaved separates standalone overhead from conditional CLAUDE.md trim without double counting MCP schema", () => {
	const saved = tokensSaved(readMeasured(BENCH), {
		discoveries: 2,
		historyTokens: 20000,
	});
	assert.deepEqual(saved, {
		discovery: 19800,
		evictor: 10000,
		standalone: {
			prefixPerTurn: -200,
			discovery: 19800,
			evictor: 10000,
		},
		withContextTrim: {
			prefixPerTurn: 900,
			discovery: 19800,
			evictor: 10000,
		},
	});
});

test("sessionCostUsd subtracts MCP schema cost in standalone mode", () => {
	const saved = { prefixPerTurn: -200, discovery: 19800, evictor: 10000 };
	const cost = sessionCostUsd(saved, PRICE, 100);
	close(cost.prefixCached, (-200 * (2.5 + 99 * 0.1)) / 1e6);
	close(cost.prefixUncached, (-200 * 100 * 2) / 1e6);
	close(cost.once, (29800 * 2) / 1e6);
	close(cost.totalCached, cost.once + cost.prefixCached);
	close(cost.totalUncached, cost.once + cost.prefixUncached);
	assert.ok(cost.totalCached > cost.totalUncached);
});

test("sessionCostUsd prices positive trimmed prefix as one cache write plus reads", () => {
	const saved = { prefixPerTurn: 900, discovery: 19800, evictor: 10000 };
	const cost = sessionCostUsd(saved, PRICE, 100);
	close(cost.prefixCached, (900 * (2.5 + 99 * 0.1)) / 1e6);
	close(cost.prefixUncached, (900 * 100 * 2) / 1e6);
	close(cost.once, (29800 * 2) / 1e6);
	close(cost.totalCached, cost.prefixCached + cost.once);
	close(cost.totalUncached, cost.prefixUncached + cost.once);
});

test("a one-request session pays only the cache write for the prefix", () => {
	const cost = sessionCostUsd(
		{ prefixPerTurn: 1e6, discovery: 0, evictor: 0 },
		PRICE,
		1,
	);
	close(cost.prefixCached, 2.5);
	close(cost.prefixUncached, 2);
});

test("cached prefix saving stays below uncached saving for long sessions on every model", () => {
	const saved = { prefixPerTurn: 7695, discovery: 0, evictor: 0 };
	for (const price of Object.values(PRICES)) {
		const cost = sessionCostUsd(saved, price, 100);
		assert.ok(cost.prefixCached < cost.prefixUncached);
	}
});

test("parseArgs keeps defaults and rejects bad input", () => {
	assert.equal(parseArgs([]).turns, 100);
	assert.equal(parseArgs(["--turns", "40"]).turns, 40);
	assert.equal(
		parseArgs(["--model", "claude-opus-5-5"]).model,
		"claude-opus-5-5",
	);
	assert.throws(() => parseArgs(["--turns", "x"]), /whole number/);
	assert.throws(() => parseArgs(["--turns", "0"]), /at least 1/);
	assert.throws(() => parseArgs(["--model", "gpt"]), /unknown model/);
	assert.throws(() => parseArgs(["--nope"]), /unknown argument/);
});
