// ShadiBrain Native Hermes & Qoder Plugin Adapter Factory.
const { normalizeEvent } = require("../shared/normalize-event");
const { classify } = require("../../src/guards/bash-guard");
const { detectSecrets } = require("../../src/core/lib");

function createPlugin(hostName) {
	return {
		name: `shadibrain-${hostName}`,
		host: hostName,
		version: "1.4.0",
		evaluate(payload) {
			const ev = normalizeEvent(hostName, "pre-tool", payload);
			if (ev.command) {
				const v = classify(ev.command);
				if (v) return { decision: v.decision, reason: v.reason };
			}
			if (ev.content && detectSecrets(ev.content).length > 0) {
				return { decision: "deny", reason: "hardcoded secret detected" };
			}
			return { decision: "allow" };
		},
	};
}

module.exports = { createPlugin, createHermesPlugin: () => createPlugin("hermes") };
