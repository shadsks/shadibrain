#!/usr/bin/env node
import { readStdinJson, writeJsonOut } from "../../shared/common.mjs";

export function handleStop(payload = {}) {
	return {
		ok: true,
		event: "Stop",
		host: "antigravity",
		sessionId: payload.sessionId || "default",
	};
}

if (process.argv[1]?.endsWith("shadibrain_stop.mjs")) {
	const input = await readStdinJson();
	writeJsonOut(handleStop(input));
}
