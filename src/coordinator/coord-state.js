// ShadiBrain Coordinator State Machine (zero runtime dependencies).
const fs = require("fs");
const os = require("os");
const path = require("path");

function statePath(customDir) {
	const base = customDir
		? path.resolve(customDir)
		: process.env.SHADIBRAIN_HOME
			? path.resolve(process.env.SHADIBRAIN_HOME)
			: path.join(os.homedir(), ".claude", "shadibrain");
	return path.join(base, "coordinator-state.json");
}

function readState(opts = {}) {
	const file = opts.statePath || statePath(opts.dir);
	if (!fs.existsSync(file)) {
		return { active: false, mode: "worker", tasks: [], updatedAt: null, statePath: file };
	}
	try {
		const data = JSON.parse(fs.readFileSync(file, "utf8"));
		return { active: false, mode: "worker", tasks: [], ...data, statePath: file };
	} catch {
		return { active: false, mode: "worker", tasks: [], updatedAt: null, statePath: file };
	}
}

function writeState(next, opts = {}) {
	const file = opts.statePath || statePath(opts.dir);
	const payload = {
		active: Boolean(next.active),
		mode: next.active ? "coordinator" : "worker",
		tasks: Array.isArray(next.tasks) ? next.tasks : [],
		updatedAt: new Date().toISOString(),
	};
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
	fs.renameSync(tmp, file);
	return { ...payload, statePath: file };
}

function activate(opts = {}) {
	const cur = readState(opts);
	return writeState({ ...cur, active: true }, opts);
}

function reset(opts = {}) {
	return writeState({ active: false, tasks: [] }, opts);
}

module.exports = { statePath, readState, writeState, activate, reset };
