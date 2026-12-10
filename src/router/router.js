// shadibrain Task-Class Model Router.
const fs = require("fs");
const path = require("path");

const DEFAULT_MATRIX = path.join(__dirname, "route-matrix.json");

function loadMatrix(file = DEFAULT_MATRIX) {
	return JSON.parse(fs.readFileSync(file, "utf8"));
}

function pickRoute(taskClass, opts = {}) {
	const matrix = loadMatrix(opts.matrixPath || DEFAULT_MATRIX);
	const route = matrix.routes[taskClass];
	if (!route) {
		throw new Error(
			`Unknown route "${taskClass}". Available: ${Object.keys(matrix.routes).join(", ")}`,
		);
	}
	const unavailable = new Set(opts.unavailable || []);
	const selected =
		route.chain.find((c) => !unavailable.has(`${c.provider}/${c.model}`)) ||
		route.chain[0];
	return { taskClass, when: route.when, selected, fallbacks: route.chain };
}

module.exports = { loadMatrix, pickRoute, DEFAULT_MATRIX };
