#!/usr/bin/env node
import { readStdinJson, writeJsonOut } from "../../shared/common.mjs";

export function handleSessionStart(payload = {}) {
	return {
		ok: true,
		event: "SessionStart",
		host: "antigravity",
		sessionId: payload.sessionId || "default",
		additionalContext:
			"[shadibrain] Safety hooks active (Bash/PS firewall, DLP write guard, 25 zero-token boosters).",
	};
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("session_start.mjs")) {
	const input = await readStdinJson();
	writeJsonOut(handleSessionStart(input));
}
