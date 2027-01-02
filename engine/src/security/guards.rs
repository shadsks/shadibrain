use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GuardVerdict {
    pub decision: &'static str,
    pub source: &'static str,
    pub reason: String,
}

const DLP_MARKERS: &[&str] = &[
    "BEGIN PRIVATE KEY",
    "ghp_",
    "sk-ant-",
    "AIzaSy",
    "sk-proj-",
    "xoxb-",
];

const BASH_SAFETY_RULES: &[(&str, &str)] = &[
    ("rm -rf /", "destructive_rm_root"),
    ("format ", "destructive_disk_format"),
    ("mkfs", "destructive_disk_format"),
    ("dd if=", "destructive_dd_write"),
    (":(){", "fork_bomb"),
    ("git push --force", "git_force_push"),
    ("git reset --hard", "git_hard_reset"),
];

const APPROVAL_GATE_RULES: &[(&str, &str)] = &[
    ("DROP TABLE", "approval_required_schema_migration"),
    ("ALTER TABLE", "approval_required_schema_migration"),
    (
        "prisma migrate deploy",
        "approval_required_schema_migration",
    ),
    ("alembic upgrade", "approval_required_schema_migration"),
    ("diesel migration run", "approval_required_schema_migration"),
    ("sqlx migrate run", "approval_required_schema_migration"),
    ("git push --force", "approval_required_force_push"),
    ("git push -f", "approval_required_force_push"),
    ("deploy --prod", "approval_required_prod_deploy"),
    ("vercel --prod", "approval_required_prod_deploy"),
    ("terraform apply", "approval_required_prod_deploy"),
    ("kubectl apply", "approval_required_prod_deploy"),
    ("helm upgrade", "approval_required_prod_deploy"),
    ("chmod 777", "approval_required_auth_permission_change"),
    ("GRANT ALL", "approval_required_auth_permission_change"),
    ("sudoers", "approval_required_auth_permission_change"),
    ("iam policy", "approval_required_auth_permission_change"),
];

const UI_EXTENSIONS: &[&str] = &[".tsx", ".jsx", ".css", ".html", ".svg"];

const BANNED_FONTS: &[&str] = &[
    "Inter",
    "Geist",
    "Roboto",
    "Space Grotesk",
    "JetBrains Mono",
];

const GRADIENT_TEXT_MARKERS: &[&str] = &[
    "bg-clip-text",
    "-webkit-background-clip: text",
    "background-clip: text",
];

const LIQUID_GLASS_MARKERS: &[&str] = &["liquid-glass", "liquid glass"];

const SLOP_ICON_MARKERS: &[&str] = &[
    "Sparkles",
    "\u{2728}",
    "\u{1F680}",
    "\u{1F525}",
    "\u{1F4A1}",
];

fn extract_str<'a>(payload: &'a Value, keys: &[&str]) -> Option<&'a str> {
    let obj = payload.as_object()?;
    for key in keys {
        if let Some(val) = obj.get(*key).and_then(Value::as_str) {
            return Some(val);
        }
    }
    None
}

fn is_ui_target(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    UI_EXTENSIONS.iter().any(|ext| lower.ends_with(ext))
}

fn check_dlp(raw: &str, event: &str, tool_name: &str) -> Option<GuardVerdict> {
    let blood = crate::blood::guard_dlp(raw);
    for marker in DLP_MARKERS {
        if raw.contains(marker) {
            return Some(GuardVerdict {
                decision: "block",
                source: "guards:dlp",
                reason: format!("DLP secret marker detected ({marker}) in {event}/{tool_name}"),
            });
        }
    }
    (blood == Some(true)).then(|| GuardVerdict {
        decision: "block",
        source: "guards:dlp",
        reason: format!("Blood DLP block in {event}/{tool_name}"),
    })
}

fn check_bash_safety(cmd: &str, event: &str, tool_name: &str) -> Option<GuardVerdict> {
    for (pattern, code) in BASH_SAFETY_RULES {
        if cmd.contains(pattern) {
            return Some(GuardVerdict {
                decision: "block",
                source: "guards:bash_safety",
                reason: format!("block:{code} ({pattern}) in {event}/{tool_name}"),
            });
        }
    }
    None
}

fn check_approval_gate(text: &str, event: &str, tool_name: &str) -> Option<GuardVerdict> {
    for (pattern, code) in APPROVAL_GATE_RULES {
        if text.contains(pattern) {
            return Some(GuardVerdict {
                decision: "block",
                source: "guards:approval_gate",
                reason: format!("block:{code} ({pattern}) in {event}/{tool_name}"),
            });
        }
    }
    None
}

fn check_design_unslop(payload: &Value, event: &str, tool_name: &str) -> Option<GuardVerdict> {
    let target_path = extract_str(
        payload,
        &["path", "file_path", "Path", "target", "filename"],
    )?;
    if !is_ui_target(target_path) {
        return None;
    }

    let owned_fallback;
    let content = match extract_str(
        payload,
        &["content", "Content", "new_string", "Replacement", "code"],
    ) {
        Some(c) => c,
        None => {
            owned_fallback = payload.to_string();
            owned_fallback.as_str()
        }
    };

    for font in BANNED_FONTS {
        if content.contains(font) {
            return Some(GuardVerdict {
                decision: "block",
                source: "guards:design_unslop",
                reason: format!(
                    "block:design_unslop_banned_font ({font}) on {target_path} in {event}/{tool_name}"
                ),
            });
        }
    }

    for marker in GRADIENT_TEXT_MARKERS {
        if content.contains(marker) {
            return Some(GuardVerdict {
                decision: "block",
                source: "guards:design_unslop",
                reason: format!(
                    "block:design_unslop_gradient_text ({marker}) on {target_path} in {event}/{tool_name}"
                ),
            });
        }
    }

    let lower_content = content.to_ascii_lowercase();
    for marker in LIQUID_GLASS_MARKERS {
        if lower_content.contains(marker) {
            return Some(GuardVerdict {
                decision: "block",
                source: "guards:design_unslop",
                reason: format!(
                    "block:design_unslop_liquid_glass ({marker}) on {target_path} in {event}/{tool_name}"
                ),
            });
        }
    }

    for marker in SLOP_ICON_MARKERS {
        if content.contains(marker) {
            return Some(GuardVerdict {
                decision: "block",
                source: "guards:design_unslop",
                reason: format!(
                    "block:design_unslop_sparkle_or_emoji_icon ({marker}) on {target_path} in {event}/{tool_name}"
                ),
            });
        }
    }

    None
}

/// Evaluates all deterministic guards (DLP, bash_safety, approval_gate, design_unslop).
/// Never panics on malformed or non-object JSON payloads.
pub fn evaluate_all(event: &str, tool_name: &str, payload: &Value) -> GuardVerdict {
    let raw = payload.to_string();

    if let Some(verdict) = check_dlp(&raw, event, tool_name) {
        return verdict;
    }

    let cmd_text = extract_str(payload, &["command", "cmd", "CommandLine"]).unwrap_or(&raw);
    if let Some(verdict) = check_bash_safety(cmd_text, event, tool_name) {
        return verdict;
    }

    if let Some(verdict) = check_approval_gate(cmd_text, event, tool_name) {
        return verdict;
    }

    if let Some(verdict) = check_design_unslop(payload, event, tool_name) {
        return verdict;
    }

    GuardVerdict {
        decision: "allow",
        source: "guards:allow",
        reason: format!("ok ({event}/{tool_name})"),
    }
}

/// Token and quota velocity governor mirroring policies/budget_governor.bl.
pub fn check_budget(burn_pct: u32, pool_ready: bool) -> &'static str {
    if burn_pct >= 95 && !pool_ready {
        return "block:quota_exhausted";
    }
    if burn_pct >= 80 && pool_ready {
        return "warn:shift_to_agx";
    }
    "allow"
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn allows_safe_payload() {
        let payload = json!({
            "command": "cargo test --release"
        });
        let verdict = evaluate_all("PreToolUse", "run_command", &payload);
        assert_eq!(verdict.decision, "allow");
        assert_eq!(verdict.source, "guards:allow");
    }

    #[test]
    fn handles_malformed_non_object_payload_without_panic() {
        let verdict_null = evaluate_all("PreToolUse", "unknown", &Value::Null);
        assert_eq!(verdict_null.decision, "allow");

        let verdict_arr = evaluate_all("PreToolUse", "unknown", &json!([1, 2, 3]));
        assert_eq!(verdict_arr.decision, "allow");
    }

    #[test]
    fn blocks_dlp_secret_markers() {
        let pem_sample = format!("sample {} header", "BEGIN PRIVATE KEY");
        let samples = [
            pem_sample.as_str(),
            "ghp_1234567890abcdef",
            "sk-ant-api03-secret",
            "AIzaSyDummyKeyValue",
            "sk-proj-secret-token",
            "xoxb-slack-bot-token",
        ];
        for secret in samples {
            let payload = json!({ "content": secret });
            let verdict = evaluate_all("PreToolUse", "write_file", &payload);
            assert_eq!(verdict.decision, "block", "expected DLP block for {secret}");
            assert_eq!(verdict.source, "guards:dlp");
        }
    }

    #[test]
    fn blocks_destructive_bash_commands() {
        for cmd in [
            "rm -rf /",
            "format C:",
            "mkfs.ext4 /dev/sda1",
            "dd if=/dev/zero of=/dev/sda",
            ":(){ :|:& };:",
            "git push --force origin main",
            "git reset --hard HEAD~5",
        ] {
            let payload = json!({ "command": cmd });
            let verdict = evaluate_all("PreToolUse", "Bash", &payload);
            assert_eq!(
                verdict.decision, "block",
                "expected bash_safety block for {cmd}"
            );
            assert_eq!(verdict.source, "guards:bash_safety");
        }
    }

    #[test]
    fn blocks_approval_gate_operations() {
        for cmd in [
            "psql -c 'DROP TABLE users;'",
            "prisma migrate deploy",
            "git push -f origin main",
            "vercel --prod",
            "chmod 777 /etc/app",
        ] {
            let payload = json!({ "command": cmd });
            let verdict = evaluate_all("PreToolUse", "Bash", &payload);
            assert_eq!(
                verdict.decision, "block",
                "expected approval_gate block for {cmd}"
            );
            assert_eq!(verdict.source, "guards:approval_gate");
        }
    }

    #[test]
    fn blocks_design_unslop_only_on_ui_targets() {
        let ui_font = json!({
            "path": "src/App.tsx",
            "content": "font-family: 'Inter', sans-serif;"
        });
        let v1 = evaluate_all("PreToolUse", "write_file", &ui_font);
        assert_eq!(v1.decision, "block");
        assert_eq!(v1.source, "guards:design_unslop");

        let ui_gradient = json!({
            "path": "styles/hero.css",
            "content": ".title { background-clip: text; }"
        });
        let v2 = evaluate_all("PreToolUse", "write_file", &ui_gradient);
        assert_eq!(v2.decision, "block");
        assert_eq!(v2.source, "guards:design_unslop");

        let ui_glass = json!({
            "path": "components/Card.jsx",
            "content": "<div className=\"liquid-glass\">Hi</div>"
        });
        let v3 = evaluate_all("PreToolUse", "write_file", &ui_glass);
        assert_eq!(v3.decision, "block");
        assert_eq!(v3.source, "guards:design_unslop");

        let ui_sparkle = json!({
            "path": "public/index.html",
            "content": "<h1>Launch \u{2728}</h1>"
        });
        let v4 = evaluate_all("PreToolUse", "write_file", &ui_sparkle);
        assert_eq!(v4.decision, "block");
        assert_eq!(v4.source, "guards:design_unslop");

        let ui_svg = json!({
            "path": "assets/icon.svg",
            "content": "<text font-family=\"Roboto\">A</text>"
        });
        let v5 = evaluate_all("PreToolUse", "write_file", &ui_svg);
        assert_eq!(v5.decision, "block");
        assert_eq!(v5.source, "guards:design_unslop");

        // Non-UI file mentioning Inter or sparkles must NOT trigger design_unslop
        let non_ui = json!({
            "path": "src/guards.rs",
            "content": "// Inter font and \u{2728} are banned in UI files"
        });
        let v_non_ui = evaluate_all("PreToolUse", "write_file", &non_ui);
        assert_eq!(v_non_ui.decision, "allow");
    }

    #[test]
    fn evaluates_budget_governor_states() {
        assert_eq!(check_budget(50, true), "allow");
        assert_eq!(check_budget(50, false), "allow");
        assert_eq!(check_budget(79, true), "allow");
        assert_eq!(check_budget(80, true), "warn:shift_to_agx");
        assert_eq!(check_budget(95, true), "warn:shift_to_agx");
        assert_eq!(check_budget(94, false), "allow");
        assert_eq!(check_budget(95, false), "block:quota_exhausted");
        assert_eq!(check_budget(100, false), "block:quota_exhausted");
    }
}
