# Preset: Design Anti-Slop (`design-unslop`)

> Opt-in preset (`presets.designUnslop: true`). Disabled by default in pure core profiles.

## Why It Exists

Coding agents default to the same recognizable visual template: `Inter` + purple-to-cyan gradient text + floating glassmorphism blur cards + emoji icons. This preset enforces intentional visual craft at tool boundaries.

## Mandatory 4-Line Pre-Flight Gate

Before writing UI, CSS, HTML, TSX, or SVG code, state:
1. **Palette**: background, surface, primary ink, secondary ink, and 1 disciplined accent.
2. **Type**: display + body + mono font pairing with clear typographic hierarchy.
3. **Radius**: single consistent border-radius scale (e.g., `4px / 8px` or `0px` architectural).
4. **Spacing**: strict spacing rhythm (`4px` or `8px` base unit).

## Automated PreToolUse Checks

- Flags overused default fonts (`Inter`, `Geist`, `Space Grotesk`, `Roboto`, `Poppins`, `Arial`, `JetBrains Mono`) in CSS declarations.
- Flags gradient text clipping (`-webkit-background-clip: text` / `bg-clip-text`).
- Flags decorative sparkle/rocket/fire emoji in UI markup.
