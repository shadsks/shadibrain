# Superbrain Blood Policies (`policies/`)

Reference policy specifications (`policies/*.bl`) and isolated Blood verification tooling for `sb-engine` / `shadibrain-engine`.

## Verified Runtime Boundary

BloodBag handles code search. Rust evaluates guards and MCP DLP policy in separate paths.

| Capability | Actual Runtime | Status |
| :--- | :--- | :--- |
| Code search (`run 6\|280\|368`, `src/v11_hotpath.rs::blood_search`) | Installed BloodBag `bgrep.exe` | Verified Blood search |
| CLI `hook PreToolUse` and MCP `sb_engine_guard` (`src/guards.rs::evaluate_all`) | Rust guards | Clean writes return `allow` from `guards:allow`. DLP markers return `block` from `guards:dlp`. |
| MCP `sb_engine_check_dlp` (`src/policy.rs::evaluate_hook`) | Rust policy fallback | Clean text returns `allow` from `rust-fallback:default`. DLP markers return `block` from `rust-fallback:shadow_sandbox`. |
| Lifecycle and loop breaker (`src/lifecycle.rs`, `src/loop_breaker.rs`) | Built-in deterministic Rust | Active |
| `blood_wasm_loaded` status (`src/policy.rs::blood_wasm_available`) | `false` (honest check via `inspect_blood_wasm_artifact`) | Cannot report `true` from file existence |

## Why `blood_wasm_loaded` Is Always `false` Today

1. **No in-process Wasm runtime**: `Cargo.toml` links only `rusqlite`, `serde`, and `serde_json`. Adding a Wasm runtime dependency or spawning a per-hook subprocess is intentionally avoided to keep hook latency deterministic and low.
2. **No false positives from file existence**: `src/policy.rs::inspect_blood_wasm_artifact` classifies `policies/build/shadow_sandbox.wasm` as `Missing`, `Invalid`, or `PresentUnloaded`, and `blood_wasm_available()` always returns `false` until a real in-process Wasm executor loads and runs the module.
3. **Legacy `policies/*.bl` files are uncompilable reference specs**: The 11 `policies/*.bl` files (`approval_gate.bl`, `bash_safety.bl`, `budget_governor.bl`, `design_unslop.bl`, `loop_breaker.bl`, `post_tool_audit.bl`, `prompt_hygiene.bl`, `quota_shield.bl`, `session_boot.bl`, `shadow_sandbox.bl`, `statusline.bl`) use `.bl` extensions, omit `package.blood`, and use non-0.0.26 syntax (`effect Pure {}`, `String`, `-> String / Pure`). Running `blood check --offline` against them fails with `no Blood workspace or package found` (exit 2) or `syntax_error: unsupported item` at `effect Pure {}` (exit 1).

## Isolated Verification

Run the offline verification script to prove:
- Installed `blood` CLI compiles, tests, executes natively, and emits valid `wasm32-wasip1` and `wasm32-unknown-unknown --emit cdylib` binaries from trusted Blood 0.0.26 fixtures in a temporary directory.
- Legacy `policies/shadow_sandbox.bl` fails `blood check --offline` with exact compiler diagnostics.
- Installed `bgrep.exe` executes real BloodBag search (directly and via engine `run 6`).
- Rust policy tests pass offline. Engine status reports `blood_wasm_loaded: false` for missing, empty, fake, and real compiled `.wasm` files.
- Both `hook PreToolUse` calls and the MCP process must exit zero. The verifier checks each clean and DLP verdict against its expected source above.

The verifier gives Cargo and the debug engine temporary paths for `USERPROFILE`, `HOME`, `SB_DB_PATH`, `SB_ACTIVATION_PATH`, and `CARGO_TARGET_DIR`. It leaves release binaries untouched.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File policies/verify-blood-policy.ps1
```

Pass `-LogPath <path>` to save the full unredacted verification transcript to a fixed file.
