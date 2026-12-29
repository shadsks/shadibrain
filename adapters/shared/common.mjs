// ShadiBrain Shared ESM Hook Runtime Library (zero runtime dependencies).
// Used by Antigravity, Cursor, OpenCode, Hermes, Qoder, and generic adapters.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function shadibrainHome() {
	const env = (process.env.SHADIBRAIN_HOME || "").trim();
	return env ? path.resolve(env) : path.join(os.homedir(), ".claude", "shadibrain");
}

export function normalizePosixPath(p) {
	return String(p || "").replace(/\\/g, "/");
}

export function readStdinJson(maxBytes = 256 * 1024) {
	return new Promise((resolve) => {
		const chunks = [];
		let total = 0;
		process.stdin.on("data", (chunk) => {
			if (total < maxBytes) {
				chunks.push(chunk);
				total += chunk.length;
			}
		});
		process.stdin.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8").replace(/^\uFEFF/, "").trim();
			if (!raw) return resolve({});
			try {
				const parsed = JSON.parse(raw);
				return resolve(parsed && typeof parsed === "object" ? parsed : {});
			} catch {
				return resolve({});
			}
		});
		process.stdin.on("error", () => resolve({}));
	});
}

export function writeJsonOut(obj) {
	process.stdout.write(`${JSON.stringify(obj)}\n`);
}

export function ensureDir(dirPath) {
	fs.mkdirSync(dirPath, { recursive: true });
}
