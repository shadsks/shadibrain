// ShadiBrain Deterministic Worker Handoff Validator (<8k chars, file:line, Verified:, Next:).
const MAX_HANDOFF_CHARS = 8000;

function validateHandoff(text, opts = {}) {
	const maxChars = opts.maxChars || MAX_HANDOFF_CHARS;
	const raw = String(text || "");
	const errors = [];

	if (!raw.trim()) errors.push("handoff report is empty");
	if (raw.length > maxChars) {
		errors.push(`handoff report exceeds ${maxChars} chars (${raw.length})`);
	}
	if (!/\bVerified\s*:/i.test(raw)) {
		errors.push("missing required 'Verified:' section");
	}
	if (!/\bNext\s*:/i.test(raw)) {
		errors.push("missing required 'Next:' section");
	}
	if (opts.requireFileCite && !/[A-Za-z0-9_./-]+\.[A-Za-z]{1,6}:\d+/.test(raw)) {
		errors.push("missing required file:line citation");
	}
	return {
		valid: errors.length === 0,
		chars: raw.length,
		maxChars,
		errors,
	};
}

module.exports = { MAX_HANDOFF_CHARS, validateHandoff };
