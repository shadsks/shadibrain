// ShadiBrain Coordinator Relay & Journal (records redacted worker handoffs).
const fs = require("fs");
const path = require("path");
const { redact } = require("../core/lib");
const { validateHandoff } = require("./handoff-validator");

function recordHandoff(journalPath, { taskId, outcome, report }) {
	const check = validateHandoff(report);
	const entry = {
		ts: new Date().toISOString(),
		taskId: String(taskId || "T0"),
		outcome: String(outcome || "done"),
		valid: check.valid,
		chars: check.chars,
		errors: check.errors,
		summary: redact(String(report || "").slice(0, 600)),
	};
	if (journalPath) {
		fs.mkdirSync(path.dirname(journalPath), { recursive: true });
		fs.appendFileSync(journalPath, `${JSON.stringify(entry)}\n`, "utf8");
	}
	return entry;
}

module.exports = { recordHandoff };
