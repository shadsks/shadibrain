# Superbrain Blood Policies (`policies/`)

Pure, effect-sandboxed policy modules compiled to Wasm (`policies/build/*.wasm`) and loaded by `sb-engine.exe`.

- `shadow_sandbox.bl`: Zero-network DLP and slop gate.
- `loop_breaker.bl`: Model-checked retry/stall state machine.

When `blood` is not installed or a `.wasm` artifact is absent, `sb-engine` falls back automatically to its built-in deterministic Rust rules (`src/policy.rs`).
