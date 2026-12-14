// Programmatic entry point for shadibrain.
const config = require("./core/config");
const lib = require("./core/lib");
const budget = require("./core/budget");
const doctor = require("./core/doctor");
const init = require("./core/init");
const statusline = require("./core/statusline");
const sessionCapture = require("./core/session-capture");
const suggest = require("./core/suggest");
const pmManual = require("./core/pm-manual");
const refine = require("./core/refine");
const bashGuard = require("./guards/bash-guard");
const bashGuardRegister = require("./guards/bash-guard-register");
const lintGate = require("./guards/lint-gate");
const lifecycleGuards = require("./guards/lifecycle-guards");
const ledger = require("./memory/ledger");
const graphifyLocal = require("./memory/graphify-local");
const precommit = require("./precommit/install");
const migrate = require("./core/migrate");
const legacyCleanup = require("./core/legacy-cleanup");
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
	pmManual,
	refine,
	bashGuard,
	bashGuardRegister,
	lintGate,
	lifecycleGuards,
	ledger,
	graphifyLocal,
	precommit,
	migrate,
	legacyCleanup,
	router,
};
