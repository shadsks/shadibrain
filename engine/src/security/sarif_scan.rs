use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Finding {
    pub rule_id: &'static str,
    pub severity: &'static str,
    pub file: String,
    pub line: usize,
    pub message: String,
}

const SECRET_RULES: &[(&str, &str, &str)] = &[
    ("DLP001", "AKIA", "AWS Access Key ID literal detected"),
    ("DLP002", "ghp_", "GitHub Personal Access Token detected"),
    ("DLP003", "sk-ant-", "Anthropic API key literal detected"),
    ("DLP004", "sk-proj-", "OpenAI API key literal detected"),
    ("DLP005", "AIzaSy", "Google API key literal detected"),
    (
        "DLP006",
        concat!("-----BEGIN ", "PRIVATE KEY-----"),
        "PEM private key block detected",
    ),
    (
        "DLP007",
        concat!("-----BEGIN ", "RSA PRIVATE KEY-----"),
        "RSA private key block detected",
    ),
];

pub fn scan_text(file: &str, content: &str) -> Vec<Finding> {
    let mut out = Vec::new();
    for (idx, line) in content.lines().enumerate() {
        if line.contains("shadibrain-allow:") {
            continue;
        }
        for &(rule_id, needle, msg) in SECRET_RULES {
            if line.contains(needle) {
                out.push(Finding {
                    rule_id,
                    severity: "error",
                    file: file.to_string(),
                    line: idx + 1,
                    message: msg.to_string(),
                });
            }
        }
    }
    out
}

pub fn scan_path(root: &Path) -> (usize, Vec<Finding>) {
    let mut files_scanned = 0usize;
    let mut findings = Vec::new();
    walk_dir(root, &mut files_scanned, &mut findings);
    (files_scanned, findings)
}

fn walk_dir(dir: &Path, count: &mut usize, findings: &mut Vec<Finding>) {
    let Ok(entries) = fs::read_dir(dir) else {
        if let Ok(text) = fs::read_to_string(dir) {
            *count += 1;
            findings.extend(scan_text(&dir.to_string_lossy(), &text));
        }
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if matches!(
            name.as_str(),
            ".git" | "node_modules" | "target" | "__pycache__"
        ) {
            continue;
        }
        if p.is_dir() {
            walk_dir(&p, count, findings);
        } else if let Ok(text) = fs::read_to_string(&p) {
            *count += 1;
            findings.extend(scan_text(&p.to_string_lossy(), &text));
        }
    }
}

pub fn build_sarif_210(findings: &[Finding]) -> Value {
    let results: Vec<Value> = findings
        .iter()
        .map(|f| {
            json!({
                "ruleId": f.rule_id,
                "level": f.severity,
                "message": { "text": f.message },
                "locations": [{
                    "physicalLocation": {
                        "artifactLocation": { "uri": f.file.replace('\\', "/") },
                        "region": { "startLine": f.line }
                    }
                }]
            })
        })
        .collect();

    json!({
        "$schema": "https://json.schemastore.org/sarif-2.1.0.json",
        "version": "2.1.0",
        "runs": [{
            "tool": {
                "driver": {
                    "name": "shadibrain-engine",
                    "version": "2.0.0",
                    "informationUri": "https://github.com/shadsks/shadibrain"
                }
            },
            "results": results
        }]
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_secrets_and_respects_inline_allow() {
        let sample = "const a = 'ghp_1234567890abcdef';\nconst b = 'ghp_allowed'; // shadibrain-allow: test\n";
        let findings = scan_text("sample.js", sample);
        assert_eq!(findings.len(), 1);
        assert_eq!(findings[0].rule_id, "DLP002");
        assert_eq!(findings[0].line, 1);

        let sarif = build_sarif_210(&findings);
        assert_eq!(sarif["version"], "2.1.0");
        assert_eq!(sarif["runs"][0]["results"].as_array().unwrap().len(), 1);
    }
}
