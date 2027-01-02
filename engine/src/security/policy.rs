//! Embedded Blood policy with independent Rust checks. Disk artifacts are diagnostic only.

use serde_json::Value;
#[cfg(test)]
use std::fs::{self, File};
#[cfg(test)]
use std::io::Read;
#[cfg(test)]
use std::path::Path;

/// Result of evaluating a hook payload against the active policy engine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyVerdict {
    /// Policy decision (`"allow"` or `"block"`).
    pub decision: &'static str,
    /// Policy origin tag.
    pub source: &'static str,
    /// Human-readable explanation naming the matched rule and hook context.
    pub reason: String,
}

/// On-disk state of a Blood Wasm policy artifact.
///
/// Even `PresentUnloaded` does not mean Wasm execution is active, because disk artifacts are never executed.
#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BloodWasmArtifactState {
    /// Artifact path does not exist or is not a regular file.
    Missing,
    /// File exists but is empty, unreadable, or lacks a valid Wasm v1 header.
    Invalid,
    /// File starts with a valid Wasm v1 header (`\0asm\x01\0\0\0`), but remains unloaded.
    PresentUnloaded,
}

#[cfg(test)]
const SHADOW_SANDBOX_WASM: &str = "shadow_sandbox.wasm";
#[cfg(test)]
const WASM_V1_HEADER: [u8; 8] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
const DLP_MARKERS: [&str; 4] = ["BEGIN PRIVATE KEY", "ghp_", "sk-ant-", "AIzaSy"];

/// Inspects a `.wasm` policy artifact path without claiming it is loaded.
#[must_use]
#[cfg(test)]
pub fn inspect_blood_wasm_artifact(path: &Path) -> BloodWasmArtifactState {
    let Ok(meta) = fs::metadata(path) else {
        return BloodWasmArtifactState::Missing;
    };
    if !meta.is_file() {
        return BloodWasmArtifactState::Missing;
    }

    let Ok(mut file) = File::open(path) else {
        return BloodWasmArtifactState::Invalid;
    };
    let mut header = [0u8; 8];
    if file.read_exact(&mut header).is_err() || header != WASM_V1_HEADER {
        return BloodWasmArtifactState::Invalid;
    }

    BloodWasmArtifactState::PresentUnloaded
}

/// Reports whether a Blood Wasm policy module in `dir` is actually loaded and
/// executable in-process.
///
/// Always returns `false` for external files, preventing file
/// existence (missing, empty, fake, or unloaded `.wasm` files) from falsely
/// reporting Blood Wasm as loaded.
#[must_use]
#[cfg(test)]
pub fn blood_wasm_available_in(dir: &Path) -> bool {
    match inspect_blood_wasm_artifact(&dir.join(SHADOW_SANDBOX_WASM)) {
        BloodWasmArtifactState::Missing
        | BloodWasmArtifactState::Invalid
        | BloodWasmArtifactState::PresentUnloaded => false,
    }
}

/// Only the pinned embedded module can become active.
#[must_use]
pub fn blood_wasm_available() -> bool {
    crate::blood::available()
}

/// Run Blood before the independent Rust checks.
#[must_use]
pub fn evaluate_hook(event: &str, tool_name: &str, payload: &Value) -> PolicyVerdict {
    let raw = payload.to_string();

    let blood = crate::blood::dlp(&raw);
    for marker in DLP_MARKERS {
        if raw.contains(marker) {
            return PolicyVerdict {
                decision: "block",
                source: if blood == Some(true) {
                    "blood:shadow_sandbox"
                } else {
                    "rust-fallback:shadow_sandbox"
                },
                reason: format!("DLP secret marker detected ({marker}) in {event}/{tool_name}"),
            };
        }
    }

    if blood == Some(true) {
        return PolicyVerdict {
            decision: "block",
            source: "blood:shadow_sandbox",
            reason: format!("Blood DLP block in {event}/{tool_name}"),
        };
    }
    PolicyVerdict {
        decision: "allow",
        source: if blood.is_some() {
            "blood:default"
        } else {
            "rust-fallback:default"
        },
        reason: format!("ok ({event}/{tool_name})"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[cfg(test)]
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_policy_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "sb_policy_{label}_{}_{}",
            std::process::id(),
            nanos
        ));
        fs::create_dir_all(&dir).expect("temp policy dir should be creatable");
        dir
    }

    #[test]
    fn inspect_blood_wasm_artifact_classifies_missing_dir_empty_fake_and_valid_header() {
        let dir = make_temp_policy_dir("inspect");
        let wasm_path = dir.join(SHADOW_SANDBOX_WASM);

        assert_eq!(
            inspect_blood_wasm_artifact(&wasm_path),
            BloodWasmArtifactState::Missing
        );

        fs::create_dir(&wasm_path).expect("create directory at wasm path");
        assert_eq!(
            inspect_blood_wasm_artifact(&wasm_path),
            BloodWasmArtifactState::Missing
        );
        fs::remove_dir(&wasm_path).expect("remove directory at wasm path");

        fs::write(&wasm_path, b"").expect("write empty artifact");
        assert_eq!(
            inspect_blood_wasm_artifact(&wasm_path),
            BloodWasmArtifactState::Invalid
        );

        fs::write(&wasm_path, b"not-wasm").expect("write fake text artifact");
        assert_eq!(
            inspect_blood_wasm_artifact(&wasm_path),
            BloodWasmArtifactState::Invalid
        );

        fs::write(&wasm_path, b"\0asm\x02\x00\x00\x00").expect("write wrong wasm version");
        assert_eq!(
            inspect_blood_wasm_artifact(&wasm_path),
            BloodWasmArtifactState::Invalid
        );

        fs::write(&wasm_path, b"\0asm\x01\x00\x00\x00\x01\x04\x01\x60")
            .expect("write valid wasm header");
        assert_eq!(
            inspect_blood_wasm_artifact(&wasm_path),
            BloodWasmArtifactState::PresentUnloaded
        );

        let _ = fs::remove_file(&wasm_path);
        let _ = fs::remove_dir(&dir);
    }

    #[test]
    fn blood_wasm_available_rejects_missing_empty_fake_and_unloaded_wasm_files() {
        let dir = make_temp_policy_dir("artifacts");
        let wasm_path = dir.join(SHADOW_SANDBOX_WASM);

        assert!(
            !blood_wasm_available_in(&dir),
            "missing artifact must report false"
        );

        fs::create_dir(&wasm_path).expect("create directory at wasm path");
        assert!(
            !blood_wasm_available_in(&dir),
            "directory named shadow_sandbox.wasm must report false"
        );
        fs::remove_dir(&wasm_path).expect("remove directory at wasm path");

        fs::write(&wasm_path, b"").expect("write empty fake artifact");
        assert!(
            !blood_wasm_available_in(&dir),
            "empty shadow_sandbox.wasm must not report loaded"
        );

        fs::write(&wasm_path, b"fake non-wasm bytes").expect("write fake text artifact");
        assert!(
            !blood_wasm_available_in(&dir),
            "fake shadow_sandbox.wasm must not report loaded"
        );

        fs::write(&wasm_path, b"\0asm\x01\x00\x00\x00").expect("write minimal wasm header");
        assert!(
            !blood_wasm_available_in(&dir),
            "unloaded wasm file without runtime must not report loaded"
        );
        assert!(
            blood_wasm_available(),
            "embedded policy must pass self-test"
        );

        let _ = fs::remove_file(&wasm_path);
        let _ = fs::remove_dir(&dir);
    }

    #[test]
    fn evaluate_hook_uses_embedded_blood_for_dlp_and_safe_inputs() {
        let pem = format!("sample {} block", "BEGIN PRIVATE KEY");
        for marker in [
            pem.as_str(),
            "ghp_0123456789",
            "sk-ant-test",
            "AIzaSyTestKey",
        ] {
            let verdict = evaluate_hook("PreToolUse", "write_file", &json!({ "text": marker }));
            assert_eq!(verdict.decision, "block");
            assert_eq!(verdict.source, "blood:shadow_sandbox");
            assert!(verdict.reason.contains("PreToolUse/write_file"));
        }

        for safe in [
            json!({ "text": "normal deterministic payload" }),
            Value::Null,
            json!(["array", "payload"]),
        ] {
            let verdict = evaluate_hook("MCP", "sb_engine_check_dlp", &safe);
            assert_eq!(verdict.decision, "allow");
            assert_eq!(verdict.source, "blood:default");
            assert_eq!(verdict.reason, "ok (MCP/sb_engine_check_dlp)");
        }
    }
}
