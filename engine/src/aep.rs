use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Component, Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub enum Decision {
    Allow,
    Ask,
    Deny,
}

impl Decision {
    pub fn as_str(&self) -> &'static str {
        match self {
            Decision::Allow => "allow",
            Decision::Ask => "ask",
            Decision::Deny => "deny",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AepVerdict {
    pub decision: Decision,
    pub wall: &'static str,
    pub reason: String,
    pub tool: String,
    pub mode: String,
}

/// Normalize a path and reject NUL bytes, Windows device prefixes, and workspace escapes.
pub fn normalize_and_check_path(
    raw: &str,
    workspace_root: Option<&Path>,
) -> Result<PathBuf, &'static str> {
    if raw.contains('\0') {
        return Err("NUL byte in path");
    }
    let trimmed = raw.trim();
    if trimmed.starts_with(r"\\?\")
        || trimmed.starts_with(r"\\.\")
        || trimmed.starts_with("//?/")
        || trimmed.starts_with("//./")
    {
        return Err("Windows device/extended path prefix blocked");
    }
    let p = Path::new(trimmed);
    let mut normalized = PathBuf::new();
    let mut depth: i32 = 0;
    for comp in p.components() {
        match comp {
            Component::ParentDir => {
                depth -= 1;
                if depth < 0 && workspace_root.is_some() {
                    return Err("Path traversal outside workspace root");
                }
                normalized.pop();
            }
            Component::CurDir => {}
            other => {
                depth += 1;
                normalized.push(other.as_os_str());
            }
        }
    }
    if let Some(root) = workspace_root {
        if normalized.is_absolute() && !normalized.starts_with(root) {
            return Err("Absolute path outside workspace root");
        }
    }
    Ok(normalized)
}

/// Evaluate AEP capability-lattice admission for a tool invocation.
pub fn admit_tool(
    tool: &str,
    target_path: Option<&str>,
    workspace_root: Option<&Path>,
    mode: &str,
) -> AepVerdict {
    if mode.eq_ignore_ascii_case("off") {
        return AepVerdict {
            decision: Decision::Allow,
            wall: "None",
            reason: "AEP mode is off".to_string(),
            tool: tool.to_string(),
            mode: "off".to_string(),
        };
    }

    if let Some(path_str) = target_path {
        if let Err(err) = normalize_and_check_path(path_str, workspace_root) {
            let decision = if mode.eq_ignore_ascii_case("audit") {
                Decision::Allow
            } else {
                Decision::Deny
            };
            return AepVerdict {
                decision,
                wall: "PathTraversal",
                reason: format!("AEP PathTraversal: {err}"),
                tool: tool.to_string(),
                mode: mode.to_string(),
            };
        }
        let lower = path_str.to_ascii_lowercase().replace('\\', "/");
        if lower.ends_with("/.env")
            || lower == ".env"
            || lower.contains("/.ssh/")
            || lower.contains("id_rsa")
            || lower.contains("credentials.json")
        {
            let decision = if mode.eq_ignore_ascii_case("audit") {
                Decision::Allow
            } else {
                Decision::Deny
            };
            return AepVerdict {
                decision,
                wall: "SecretBoundary",
                reason: format!("AEP SecretBoundary: protected credential path '{path_str}'"),
                tool: tool.to_string(),
                mode: mode.to_string(),
            };
        }
    }

    let t = tool.to_ascii_lowercase();
    if matches!(t.as_str(), "bash" | "shell" | "run_command" | "exec") {
        return AepVerdict {
            decision: Decision::Ask,
            wall: "ExecBoundary",
            reason: "Shell execution requires policy/bash-firewall check".to_string(),
            tool: tool.to_string(),
            mode: mode.to_string(),
        };
    }

    AepVerdict {
        decision: Decision::Allow,
        wall: "None",
        reason: "Admitted by AEP lattice".to_string(),
        tool: tool.to_string(),
        mode: mode.to_string(),
    }
}

/// Resolve cross-gate precedence: hard-deny > AEP deny > ask > allow.
#[cfg(test)]
pub fn resolve_precedence(bash_decision: Decision, aep_decision: Decision) -> Decision {
    if bash_decision == Decision::Deny || aep_decision == Decision::Deny {
        Decision::Deny
    } else if bash_decision == Decision::Ask || aep_decision == Decision::Ask {
        Decision::Ask
    } else {
        Decision::Allow
    }
}

pub fn verdict_json(v: &AepVerdict) -> Value {
    json!({
        "decision": v.decision.as_str(),
        "wall": v.wall,
        "reason": v.reason,
        "tool": v.tool,
        "mode": v.mode
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_path_traversal_and_device_prefixes() {
        let root = Path::new("/workspace");
        assert!(normalize_and_check_path("../../etc/passwd", Some(root)).is_err());
        assert!(normalize_and_check_path(r"\\?\C:\Windows\System32", Some(root)).is_err());
        assert!(normalize_and_check_path("src/main.rs\0.txt", Some(root)).is_err());
        assert!(normalize_and_check_path("src/main.rs", Some(root)).is_ok());
    }

    #[test]
    fn enforces_secret_boundary_and_precedence() {
        let v = admit_tool("read_file", Some(".env"), None, "enforce");
        assert_eq!(v.decision, Decision::Deny);
        assert_eq!(v.wall, "SecretBoundary");
        assert_eq!(
            resolve_precedence(Decision::Allow, Decision::Deny),
            Decision::Deny
        );
        assert_eq!(
            resolve_precedence(Decision::Ask, Decision::Allow),
            Decision::Ask
        );
    }
}
