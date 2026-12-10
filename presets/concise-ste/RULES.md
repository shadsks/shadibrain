# Preset: Concise STE / Caveman-Lite (`concise-ste`)

> Opt-in preset (`presets.conciseSte: true`, optionally `presets.noEmDash: true`).

## Rules

- Active voice, one idea per sentence (target <=20 words).
- Skip filler, throat-clearing, apologies, and narration ("Running tests", not "Now I am going to run the test suite").
- Short, never thin: always preserve exact `file:line`, commands, numbers, exit codes, and unknowns.
- Optional `noEmDash`: blocks Unicode U+2014 em-dash characters in writes (use colon, comma, period, or parentheses).
