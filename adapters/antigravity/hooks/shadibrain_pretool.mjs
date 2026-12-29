#!/usr/bin/env node
import { createRequire } from "node:module";
import { readStdinJson, writeJsonOut } from "../../shared/common.mjs";

const require = createRequire(import.meta.url);
const { classify } = require("../../../src/guards/bash-guard.js");
const { detectSecrets } = require("../../../src/core/lib.js");
const { normalizeEvent } = require("../../shared/normalize-event.js");

export function handlePreTool(payload = {}) {
	const ev = normalizeEvent("antigravity", "pre-tool", payload);
	if (ev.command) {
		const verdict = classify(ev.command, { powershell: process.platform === "win32" });
		if (verdict && verdict.decision === "deny") {
			return { decision: "deny", reason: `shadibrain bash-guard: ${verdict.reason}` };
		}
		if (verdict && verdict.decision === "ask") {
			return { decision: "ask", reason: `shadibrain bash-guard: ${verdict.reason}` };
		}
	}
	if (ev.content) {
		const secrets = detectSecrets(ev.content);
		if (secrets.length > 0) {
			return {
				decision: "deny",
				reason: `shadibrain dlp: blocked hardcoded secret (${secrets[0].id})`,
			};
		}
	}
	return { decision: "allow" };
}

if (process.argv[1]?.endsWith("shadibrain_pretool.mjs")) {
	const input = await readStdinJson();
	const res = handlePreTool(input);
	writeJsonOut(res);
	if (res.decision === "deny") process.exit(2);
}
