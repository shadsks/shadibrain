// ShadiBrain Portable Team Config Bundle Export/Import (strict DLP secret stripping).
const fs = require("fs");
const { redact } = require("./lib");

function exportBundle(configObj) {
	const clean = JSON.parse(redact(JSON.stringify(configObj || {})));
	delete clean.apiKey;
	delete clean.token;
	delete clean.secret;
	return {
		schemaVersion: 1,
		exportedAt: new Date().toISOString(),
		config: clean,
	};
}

function importBundle(bundlePath) {
	const raw = fs.readFileSync(bundlePath, "utf8");
	const parsed = JSON.parse(raw);
	if (!parsed || typeof parsed !== "object" || !parsed.config) {
		throw new Error("invalid shadibrain team bundle: missing config object");
	}
	return parsed.config;
}

module.exports = { exportBundle, importBundle };
