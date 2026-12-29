#!/usr/bin/env node
import { readStdinJson, writeJsonOut } from "../../shared/common.mjs";

export function handleInject(payload = {}) {
	return {
		ok: true,
		event: "SessionStart",
		host: "antigravity",
		sessionId: payload.sessionId || "default",
		injected: true,
	};
}

if (process.argv[1]?.endsWith("shadibrain_inject.mjs")) {
	const input = await readStdinJson();
	writeJsonOut(handleInject(input));
}
