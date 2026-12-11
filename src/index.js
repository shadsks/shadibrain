// Programmatic entry point for shadibrain.
const config = require("./core/config");
const lib = require("./core/lib");
const budget = require("./core/budget");
const doctor = require("./core/doctor");
const init = require("./core/init");
const statusline = require("./core/statusline");
const sessionCapture = require("./core/session-capture");
const suggest = require("./core/suggest");
const bashGuard = require("./guards/bash-guard");
const lintGate = require("./guards/lint-gate");
const lifecycleGuards = require("./guards/lifecycle-guards");
const ledger = require("./memory/ledger");
const router = require("./router/router");

module.exports = {
	config,
	lib,
	budget,
	doctor,
	init,
	statusline,
	sessionCapture,
	suggest,
	bashGuard,
	lintGate,
	lifecycleGuards,
	ledger,
	router,
};
