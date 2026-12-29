// ShadiBrain Coordinator Guard: prevents unapproved direct code edits when coordinator mode is active.
const { readState } = require("./coord-state");

const EDIT_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const ALLOWED_COORD_PATHS = /(?:^|\/)(?:docs\/|README\.md|CHANGELOG\.md|task_plan\.md|findings\.md|progress\.md)/i;

function checkCoordinatorEdit(input, opts = {}) {
	const state = opts.state || readState(opts);
	if (!state.active) return { decision: "allow", reason: "coordinator mode inactive" };
	const tool = String(input?.tool_name || "");
	if (!EDIT_TOOLS.has(tool)) return { decision: "allow", reason: "non-edit tool" };

	const filePath = String(input?.tool_input?.file_path || input?.tool_input?.path || "").replace(/\\/g, "/");
	if (ALLOWED_COORD_PATHS.test(filePath)) {
		return { decision: "allow", reason: "coordinator doc/plan edit allowed" };
	}
	return {
		decision: "deny",
		reason: `coordinator-guard: direct code edit to '${filePath}' blocked in coordinator mode; delegate to a worker task.`,
	};
}

module.exports = { checkCoordinatorEdit, EDIT_TOOLS };
