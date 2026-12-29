// Cross-OS Python 3.11+ discovery fallback (python3, python, py -3).
const { spawnSync } = require("child_process");

function discoverPython(candidates = null) {
	const list =
		candidates ||
		(process.platform === "win32"
			? [
					{ cmd: "python", prefix: [] },
					{ cmd: "py", prefix: ["-3"] },
					{ cmd: "python3", prefix: [] },
				]
			: [
					{ cmd: "python3", prefix: [] },
					{ cmd: "python", prefix: [] },
				]);

	for (const c of list) {
		const r = spawnSync(c.cmd, [...c.prefix, "--version"], {
			encoding: "utf8",
			timeout: 3000,
			windowsHide: true,
		});
		if (!r.error && r.status === 0) {
			const ver = `${r.stdout || ""}${r.stderr || ""}`.trim();
			if (/Python\s+3\.(?:1[1-9]|[2-9]\d)/i.test(ver)) {
				return { found: true, cmd: c.cmd, prefix: c.prefix, version: ver };
			}
		}
	}
	return { found: false, cmd: null, prefix: [], version: null };
}

module.exports = { discoverPython };
