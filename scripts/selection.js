"use strict";
const { createHash } = require("node:crypto");
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

function parser(decode = JSON.parse) {
	const cache = new Map();
	return text => {
		if (!cache.has(text)) {
			try {
				cache.set(text, { value: decode(text) });
			} catch (error) {
				cache.set(text, { error });
			}
		}
		const entry = cache.get(text);
		if ("error" in entry) throw entry.error;
		return entry.value;
	};
}

function propose(text) {
	const runs = [];
	const seen = new Map();
	let last;
	for (const [line] of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
		const previous = runs.at(-1);
		if (previous && last === line) previous[0]++;
		else {
			runs.push([1, seen.get(line) ?? line]);
			if (!seen.has(line)) seen.set(line, runs.length - 1);
		}
		last = line;
	}
	return Buffer.from(JSON.stringify(runs));
}

function recover(result) {
	const { mode, output, raw_bytes: size } = result;
	if (hash(output) !== result.chosen_sha256) throw Error("Chosen digest mismatch");
	let raw = output;
	if (mode === "runs") {
		let remaining = size;
		const runs = JSON.parse(output.toString());
		const parts = runs.map(([count, value], index) => {
			const line = Number.isInteger(value) && value >= 0 && value < index ? runs[value][1] : value;
			if (!Number.isSafeInteger(count) || count < 1 || typeof line !== "string" || !line ||
				count > remaining / Buffer.byteLength(line)) throw Error("Invalid evidence run");
			remaining -= count * Buffer.byteLength(line);
			return line.repeat(count);
		});
		raw = Buffer.from(parts.join(""));
	} else if (mode !== "raw") throw Error("Unknown selection mode");
	if (raw.length !== size || hash(raw) !== result.raw_sha256) throw Error("Raw digest mismatch");
	return raw;
}

function select(raw, recoveryBytes = 0) {
	if (!Number.isSafeInteger(recoveryBytes) || recoveryBytes < 0) throw RangeError("Invalid recovery bytes");
	if (!Buffer.isBuffer(raw)) throw TypeError("Expected stream bytes");
	const text = raw.toString();
	const valid = Buffer.from(text).equals(raw);
	const proposal = valid ? propose(text) : raw;
	const metrics = {
		raw_bytes: raw.length, proposed_bytes: proposal.length,
		raw_sha256: hash(raw), proposed_sha256: hash(proposal),
	};
	if (proposal.length < raw.length) {
		const candidate = { ...metrics, mode: "runs", output: proposal,
			chosen_bytes: proposal.length, chosen_sha256: metrics.proposed_sha256 };
		const { output, ...header } = candidate;
		const framed = Buffer.byteLength(JSON.stringify(header) + "\n") + output.length;
		if (framed + recoveryBytes < raw.length && recover(candidate).equals(raw)) return candidate;
	}
	return { ...metrics, mode: "raw", output: raw, chosen_bytes: raw.length, chosen_sha256: metrics.raw_sha256 };
}

module.exports = { select, recover, parser };
