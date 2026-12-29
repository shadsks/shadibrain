#!/usr/bin/env node
import { readStdinJson, writeJsonOut } from "../../shared/common.mjs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { normalizeEvent } = require("../../shared/normalize-event.js");

export function handlePostTool(payload = {}) {
	const ev = normalizeEvent("antigravity", "post-tool", payload);
	return { ok: true, event: "PostToolUse", tool: ev.toolName || "unknown" };
}

if (process.argv[1]?.endsWith("shadibrain_posttool.mjs")) {
	const input = await readStdinJson();
	writeJsonOut(handlePostTool(input));
}
