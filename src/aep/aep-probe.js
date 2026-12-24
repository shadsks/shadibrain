#!/usr/bin/env node

// ShadiBrain AEP Diagnostic Probe (zero runtime dependencies).
// Tests how AEP policy would classify a tool call without executing the tool
// and without writing to the audit journal (dry-run by default).
//
// Usage:
//   node src/aep/aep-probe.js --tool Bash --command "rm -rf /" [--mode enforce|audit|off] [--aep-dir DIR] [--json]
//   node src/aep/aep-probe.js --tool Write --file src/a.js --content "const x = 1;" [--json]

const { evaluateCall } = require("./aep-admit");

function probeCall({ tool, command, filePath, content, input, mode, aepDir, policyPath, grantsPath, strictAsk }) {
	const toolInput = input && typeof input === "object" ? { ...input } : {};
	if (typeof command === "string") toolInput.command = command;
	if (typeof filePath === "string") toolInput.file_path = filePath;
	if (typeof content === "string") toolInput.content = content;

	const verdict = evaluateCall(
		{
			tool_name: tool,
			tool_input: toolInput,
			session_id: "aep-probe",
		},
		{
			mode,
			aepDir,
			policyPath,
			grantsPath,
			strictAsk: Boolean(strictAsk),
		},
	);

	return {
		dryRun: true,
		...verdict,
	};
}

function main(argv = process.argv.slice(2)) {
	const flags = {};
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === "--json" || a === "--strict-ask") {
			flags[a.slice(2)] = true;
		} else if (a.startsWith("--") && argv[i + 1] !== undefined) {
			flags[a.slice(2)] = argv[++i];
		}
	}

	if (!flags.tool) {
		throw new Error(
			'usage: aep-probe --tool <ToolName> [--command "..."] [--file PATH] [--content "..."] [--mode enforce|audit|off] [--json]',
		);
	}

	let parsedInput;
	if (flags.input) {
		parsedInput = JSON.parse(flags.input);
	}

	const res = probeCall({
		tool: flags.tool,
		command: flags.command,
		filePath: flags.file,
		content: flags.content,
		input: parsedInput,
		mode: flags.mode,
		aepDir: flags["aep-dir"],
		policyPath: flags.policy,
		grantsPath: flags.grants,
		strictAsk: Boolean(flags["strict-ask"]),
	});

	if (flags.json) {
		process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
	} else {
		process.stdout.write(
			`[probe:${res.mode}] ${res.actionPath} -> ${res.decision.toUpperCase()} (enforced=${res.enforcedDecision.toUpperCase()}) | ${res.reason}\n`,
		);
	}
	return res;
}

module.exports = {
	probeCall,
	main,
};

if (require.main === module) {
	try {
		const res = main();
		if (res.enforcedDecision === "deny") process.exitCode = 2;
	} catch (err) {
		process.stderr.write(`aep-probe: ${err.message}\n`);
		process.exit(1);
	}
}
