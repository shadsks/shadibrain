// ShadiBrain Unified Multi-Host Hook Event Normalizer (zero runtime dependencies).
// Normalizes lifecycle hook payloads from Claude Code, Antigravity, Cursor,
// OpenCode, Hermes, Qoder, and generic hosts into one canonical schema:
//   { host, event, stage, toolName, command, filePath, content, sessionId, raw }

const HOST_ALIASES = {
	claude: "claude",
	"claude-code": "claude",
	antigravity: "antigravity",
	agy: "antigravity",
	cursor: "cursor",
	opencode: "opencode",
	hermes: "hermes",
	qoder: "qoder",
	generic: "generic",
};

const EVENT_STAGE_MAP = {
	sessionstart: "session-start",
	session_start: "session-start",
	"session-start": "session-start",
	pretooluse: "pre-tool",
	"pre-tool": "pre-tool",
	pretool: "pre-tool",
	"before-shell": "pre-tool",
	"before-edit": "pre-tool",
	posttooluse: "post-tool",
	"post-tool": "post-tool",
	posttool: "post-tool",
	"after-edit": "post-tool",
	stop: "stop",
	sessionend: "stop",
	"session-end": "stop",
};

function normalizeHost(host) {
	const key = String(host || "generic").trim().toLowerCase();
	return HOST_ALIASES[key] || "generic";
}

function normalizeEvent(host, event, payload = {}) {
	const normHost = normalizeHost(host);
	const rawEvent = String(event || payload.hook_event_name || payload.event || "pre-tool").trim();
	const stage = EVENT_STAGE_MAP[rawEvent.toLowerCase()] || "pre-tool";

	let toolName = payload.tool_name || payload.toolName || payload.tool || "";
	let toolInput = payload.tool_input || payload.toolInput || payload.args || {};

	// Antigravity native shape: { toolCall: { name, args } }
	if (normHost === "antigravity" && payload.toolCall && typeof payload.toolCall === "object") {
		toolName = payload.toolCall.name || toolName;
		toolInput = payload.toolCall.args || toolInput;
	}

	// Cursor native shape: { command } or { file_path, content }
	if (normHost === "cursor" && !toolName) {
		if (typeof payload.command === "string") {
			toolName = "Bash";
			toolInput = { command: payload.command };
		} else if (typeof payload.file_path === "string" || typeof payload.path === "string") {
			toolName = "Edit";
			toolInput = {
				file_path: payload.file_path || payload.path,
				content: payload.content || payload.new_string || "",
			};
		}
	}

	const command =
		toolInput.command ||
		toolInput.CommandLine ||
		payload.command ||
		"";
	const filePath =
		toolInput.file_path ||
		toolInput.Path ||
		toolInput.path ||
		payload.file_path ||
		"";
	const content =
		toolInput.content ||
		toolInput.Content ||
		toolInput.new_string ||
		toolInput.Replacement ||
		"";

	return {
		host: normHost,
		event: rawEvent,
		stage,
		toolName: String(toolName || ""),
		command: String(command || ""),
		filePath: String(filePath || ""),
		content: String(content || ""),
		sessionId: String(payload.session_id || payload.sessionId || "default"),
		raw: payload,
	};
}

module.exports = {
	HOST_ALIASES,
	EVENT_STAGE_MAP,
	normalizeHost,
	normalizeEvent,
};
