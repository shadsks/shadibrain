// Opt-in Design Anti-Slop PreToolUse gate.
// Inspects UI/CSS/HTML/TSX/SVG writes for high-confidence AI-slop patterns.
const path = require("path");

const VISUAL_EXTS = new Set([
	".css",
	".scss",
	".html",
	".htm",
	".tsx",
	".jsx",
	".svg",
	".vue",
	".svelte",
]);

const BANNED_FONT_RE =
	/font-family\s*:\s*[^;}\n]*(?:'|"|\b)(?:Inter|Geist|Space Grotesk|Roboto|Poppins|Arial|JetBrains Mono)(?:'|"|\b)/i;
const GRADIENT_TEXT_RE = /-webkit-background-clip\s*:\s*text|bg-clip-text/i;
const SPARKLE_EMOJI_RE = /[\u2728\u{1F680}\u{1F525}]/u;

function checkDesignWrite(filePath, content) {
	const ext = path.extname(String(filePath || "")).toLowerCase();
	if (!VISUAL_EXTS.has(ext)) return null;
	const text = String(content || "");

	if (BANNED_FONT_RE.test(text)) {
		return "generic default font detected in font-family (Inter/Geist/Space Grotesk/Roboto/Poppins/Arial/JetBrains Mono). Choose a distinctive editorial or humanist pairing (e.g. Plus Jakarta Sans, IBM Plex Sans, Newsreader, Fira Code).";
	}
	if (GRADIENT_TEXT_RE.test(text)) {
		return "gradient text clip detected (-webkit-background-clip: text / bg-clip-text). Use solid high-contrast ink instead.";
	}
	if (ext !== ".svg" && SPARKLE_EMOJI_RE.test(text)) {
		return "decorative sparkle/rocket/fire emoji detected in UI markup. Use crisp custom inline SVG geometry instead.";
	}
	return null;
}

module.exports = { checkDesignWrite, VISUAL_EXTS };
