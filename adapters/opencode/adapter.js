// ShadiBrain Native OpenCode Plugin Adapter.
const { normalizeEvent } = require("../shared/normalize-event");
const { classify } = require("../../src/guards/bash-guard");
const { detectSecrets } = require("../../src/core/lib");

function createOpenCodePlugin() {
	return {
		name: "shadibrain-opencode",
		version: "1.4.0",
		onToolCall(payload) {
			const ev = normalizeEvent("opencode", "pre-tool", payload);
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

module.exports = { createOpenCodePlugin };
