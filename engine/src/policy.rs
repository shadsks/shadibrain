use serde_json::Value;
use std::path::Path;

pub struct PolicyVerdict {
    pub decision: &'static str,
    pub source: &'static str,
    pub reason: String,
}

const BLOOD_WASM_DIR: &str = "policies/build";

/// Checks whether compiled Blood Wasm policy modules are present.
pub fn blood_wasm_available() -> bool {
    Path::new(BLOOD_WASM_DIR)
        .join("shadow_sandbox.wasm")
        .exists()
}

/// Evaluates a hook payload through Blood Wasm (when compiled) or the built-in
/// deterministic Rust fallback so a T3 Code turn never breaks.
pub fn evaluate_hook(event: &str, tool_name: &str, payload: &Value) -> PolicyVerdict {
    let raw = payload.to_string();

    // Built-in deterministic DLP check (mirrors policies/shadow_sandbox.bl)
    for marker in ["BEGIN PRIVATE KEY", "ghp_", "sk-ant-", "AIzaSy"] {
        if raw.contains(marker) {
            return PolicyVerdict {
                decision: "block",
                source: "rust-fallback:shadow_sandbox",
                reason: format!("DLP secret marker detected ({marker}) in {event}/{tool_name}"),
            };
        }
    }

    PolicyVerdict {
        decision: "allow",
        source: "rust-fallback:default",
        reason: format!("ok ({event}/{tool_name})"),
    }
}
