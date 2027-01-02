//! Core unit tests for activation types, anonymization, normalization, and read-only summaries.

use super::store::lock_path_for;
use super::types::sha256;
use super::*;
use serde_json::Value;
use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static TEST_SEQ: AtomicU64 = AtomicU64::new(0);

pub(super) fn temp_evidence_path(label: &str) -> PathBuf {
    let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
    env::temp_dir()
        .join(format!("sb_act_{label}_{}_{seq}", std::process::id()))
        .join("runtime")
        .join("provider-activation.jsonl")
}

pub(super) fn cleanup_temp_evidence(path: &Path) {
    let _ = fs::remove_file(path);
    let _ = fs::remove_file(lock_path_for(path));
}

pub(super) fn count_tmp_files(path: &Path) -> usize {
    let Some(dir) = path.parent() else {
        return 0;
    };
    fs::read_dir(dir)
        .ok()
        .map(|entries| {
            entries
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
                .count()
        })
        .unwrap_or(0)
}

fn hex_digest(bytes: &[u8; 32]) -> String {
    let mut s = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

#[test]
fn sha256_matches_nist_vectors() {
    assert_eq!(
        hex_digest(&sha256(b"abc")),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert_eq!(
        hex_digest(&sha256(b"")),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
}

#[test]
fn provider_resolution_maps_known_and_never_defaults_to_antigravity() {
    assert_eq!(Provider::parse("claude"), Provider::Claude);
    assert_eq!(Provider::parse("cc"), Provider::Claude);
    assert_eq!(Provider::parse("claudeAgent_2"), Provider::Claude);
    assert_eq!(Provider::parse("antigravity"), Provider::Antigravity);
    assert_eq!(Provider::parse("antigravity_2"), Provider::Antigravity);
    assert_eq!(Provider::parse("codex"), Provider::Codex);
    assert_eq!(Provider::parse("cursor"), Provider::Cursor);
    assert_eq!(Provider::parse("gemini"), Provider::Gemini);
    assert_eq!(Provider::parse(""), Provider::Unknown);
    assert_eq!(Provider::parse("some-weird-client"), Provider::Unknown);

    assert_eq!(Provider::resolve(None, None), Provider::Unknown);
    assert_eq!(Provider::resolve(Some(""), None), Provider::Unknown);
    assert_eq!(Provider::resolve(None, Some("cursor")), Provider::Cursor);
    assert_eq!(
        Provider::resolve(Some("bogus"), Some("antigravity")),
        Provider::Unknown
    );
}

#[test]
fn hook_event_and_result_classify_native_variants() {
    assert_eq!(HookEvent::classify("SessionStart"), HookEvent::SessionStart);
    assert_eq!(HookEvent::classify("sessionStart"), HookEvent::SessionStart);
    assert_eq!(HookEvent::classify("PreToolUse"), HookEvent::PreToolUse);
    assert_eq!(HookEvent::classify("BeforeTool"), HookEvent::PreToolUse);
    assert_eq!(
        HookEvent::classify("beforeShellExecution"),
        HookEvent::PreToolUse
    );
    assert_eq!(HookEvent::classify("PostToolUse"), HookEvent::PostToolUse);
    assert_eq!(HookEvent::classify("afterFileEdit"), HookEvent::PostToolUse);
    assert_eq!(
        HookEvent::classify("PreInvocation"),
        HookEvent::PreInvocation
    );
    assert_eq!(
        HookEvent::classify("UserPromptSubmit"),
        HookEvent::UserPromptSubmit
    );
    assert_eq!(HookEvent::classify("Stop"), HookEvent::Stop);
    assert_eq!(HookEvent::classify("SessionEnd"), HookEvent::Stop);
    assert_eq!(HookEvent::classify("SubagentStop"), HookEvent::Stop);
    assert_eq!(HookEvent::classify("PreCompact"), HookEvent::Stop);
    assert_eq!(HookEvent::classify("totally_custom_hook"), HookEvent::Other);

    assert_eq!(
        ActivationResult::from_decision("allow"),
        ActivationResult::Allow
    );
    assert_eq!(
        ActivationResult::from_decision("block"),
        ActivationResult::Block
    );
    assert_eq!(
        ActivationResult::from_decision("deny"),
        ActivationResult::Block
    );
    assert_eq!(
        ActivationResult::from_decision("warn"),
        ActivationResult::Warn
    );
    assert_eq!(
        ActivationResult::from_decision("weird"),
        ActivationResult::Error
    );
}

#[test]
fn anonymous_session_hash_correlates_without_leaking_raw_id() {
    let raw_id = "sess-secret-user-987654321";
    let h1 = anonymize_session_id(Provider::Claude, Some(raw_id)).expect("hash expected");
    let h2 = anonymize_session_id(Provider::Claude, Some(raw_id)).expect("hash expected");
    let h_other =
        anonymize_session_id(Provider::Claude, Some("sess-different")).expect("hash expected");
    let h_cross = anonymize_session_id(Provider::Codex, Some(raw_id)).expect("hash expected");

    assert_eq!(h1, h2);
    assert_ne!(h1, h_other);
    assert_ne!(h1, h_cross);
    assert_eq!(h1.len(), 16);
    assert!(h1
        .chars()
        .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
    assert!(!h1.contains("sess"));
    assert!(!h1.contains("9876"));
    assert_eq!(anonymize_session_id(Provider::Claude, None), None);
    assert_eq!(anonymize_session_id(Provider::Claude, Some("   ")), None);
}

#[test]
fn normalize_supports_legacy_nested_and_provider_native_payloads() {
    let legacy = normalize_hook_input(
        r#"{"event":"PreToolUse","tool_name":"write_file","payload":{"path":"src/App.tsx","content":"Inter","session_key":"legacy-s1"}}"#,
    );
    assert_eq!(legacy.event, "PreToolUse");
    assert_eq!(legacy.tool_name, "write_file");
    assert_eq!(legacy.session_id.as_deref(), Some("legacy-s1"));
    assert_eq!(legacy.payload["path"], "src/App.tsx");
    assert_eq!(legacy.payload["content"], "Inter");
    assert!(!legacy.malformed);

    let claude = normalize_hook_input(
        r#"{"session_id":"cc-42","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"rm -rf /"}}"#,
    );
    assert_eq!(claude.event, "PreToolUse");
    assert_eq!(claude.tool_name, "Bash");
    assert_eq!(claude.session_id.as_deref(), Some("cc-42"));
    assert_eq!(claude.payload["command"], "rm -rf /");
    assert!(!claude.malformed);

    let nested = normalize_hook_input(
        r#"{"event":"PreToolUse","tool_name":"Write","payload":{"session_id":"nest-7","tool_input":{"file_path":"src/Card.jsx","content":"liquid-glass"}}}"#,
    );
    assert_eq!(nested.session_id.as_deref(), Some("nest-7"));
    assert_eq!(nested.payload["file_path"], "src/Card.jsx");
    assert_eq!(nested.payload["content"], "liquid-glass");

    let agy = normalize_hook_input(
        r#"{"conversationId":"agy-conv-9","toolCall":{"id":"tc1","name":"run_command","args":{"CommandLine":"git push --force origin main"}}}"#,
    );
    assert_eq!(agy.tool_name, "run_command");
    assert_eq!(agy.session_id.as_deref(), Some("agy-conv-9"));
    assert_eq!(agy.payload["CommandLine"], "git push --force origin main");

    let post = normalize_hook_input(
        r#"{"session_id":"p1","tool_name":"Bash","tool_input":{"command":"cargo test"},"tool_response":{"exit_code":1,"is_error":true}}"#,
    );
    let post_payload = post.payload_for_post_tool();
    assert_eq!(post_payload["exit_code"], 1);
    assert_eq!(post_payload["is_error"], true);
    assert_eq!(post_payload["session_id"], "p1");

    let bad = normalize_hook_input("{broken ghp_secret123");
    assert!(bad.malformed);
    assert_eq!(
        bad.payload,
        Value::String("{broken ghp_secret123".to_string())
    );
}

#[test]
fn record_is_bounded_by_entries_and_bytes_without_leaking_identifiers() {
    let path = temp_evidence_path("bounded");
    let raw_sid = "raw_session_identifier_XYZ_999";
    for i in 0..12u64 {
        let rec = ActivationRecord {
            ts: 1_700_000_000 + i,
            event: HookEvent::PreToolUse,
            provider: Provider::Claude,
            result: ActivationResult::Allow,
            elapsed_us: 100 + i,
            session_hash: anonymize_session_id(Provider::Claude, Some(raw_sid)),
            loop_breaker_error: None,
        };
        record_to_path(&path, &rec, 5, 4096).expect("record write should succeed");
    }

    let raw = fs::read_to_string(&path).expect("evidence file should exist");
    let lines: Vec<&str> = raw.lines().filter(|l| !l.trim().is_empty()).collect();
    assert_eq!(lines.len(), 5, "should retain only newest 5 entries");
    assert!(!raw.contains(raw_sid), "raw session id must never appear");
    assert!(!raw.contains("C:\\"), "raw windows path must never appear");
    assert_eq!(count_tmp_files(&path), 0, "no temp files left behind");

    let parsed: Vec<ActivationRecord> = lines
        .iter()
        .map(|l| serde_json::from_str(l).expect("valid jsonl"))
        .collect();
    assert_eq!(parsed[0].ts, 1_700_000_007);
    assert_eq!(parsed[4].ts, 1_700_000_011);
    cleanup_temp_evidence(&path);

    let byte_path = temp_evidence_path("byte_bound");
    for i in 0..10u64 {
        let rec = ActivationRecord {
            ts: 1_700_001_000 + i,
            event: HookEvent::SessionStart,
            provider: Provider::Cursor,
            result: ActivationResult::Allow,
            elapsed_us: 10 + i,
            session_hash: anonymize_session_id(Provider::Cursor, Some("c-1")),
            loop_breaker_error: None,
        };
        record_to_path(&byte_path, &rec, 50, 300).expect("byte-bounded write");
    }
    let meta_len = fs::metadata(&byte_path).expect("metadata").len();
    assert!(
        meta_len <= 300,
        "file size {meta_len} must stay <= 300 bytes"
    );
    assert_eq!(count_tmp_files(&byte_path), 0);
    cleanup_temp_evidence(&byte_path);
}

#[test]
fn summary_is_strictly_read_only_and_reports_real_coverage_and_gaps() {
    let missing = temp_evidence_path("missing_ro");
    assert!(!missing.exists());
    let empty_sum = summarize_path(&missing);
    assert!(!missing.exists(), "read-only summary must not create file");
    assert!(
        !lock_path_for(&missing).exists(),
        "read-only summary must not create lock file"
    );
    assert!(
        !missing.parent().unwrap().exists(),
        "read-only summary must not create parent dirs"
    );
    assert_eq!(empty_sum["read_only"], true);
    assert_eq!(empty_sum["telemetry_status"], "empty");
    assert!(empty_sum["telemetry_error"].is_null());
    assert_eq!(empty_sum["evidence_exists"], false);
    assert_eq!(empty_sum["observed_events"], 0);
    assert_eq!(
        empty_sum["coverage"]["missing_providers"]
            .as_array()
            .unwrap()
            .len(),
        5
    );
    assert!(empty_sum["gaps"]
        .as_array()
        .unwrap()
        .iter()
        .any(|g| g == "no_activation_evidence_recorded"));

    let populated = temp_evidence_path("populated");
    let recs = [
        ActivationRecord::new(
            HookEvent::SessionStart,
            Provider::Claude,
            ActivationResult::Allow,
            50,
            Some("s-claude-1"),
        ),
        ActivationRecord::new(
            HookEvent::PreToolUse,
            Provider::Claude,
            ActivationResult::Block,
            80,
            Some("s-claude-1"),
        ),
        ActivationRecord::new(
            HookEvent::SessionStart,
            Provider::Codex,
            ActivationResult::Allow,
            40,
            Some("s-codex-1"),
        ),
        ActivationRecord::new(
            HookEvent::PreToolUse,
            Provider::Codex,
            ActivationResult::Allow,
            60,
            Some("s-codex-1"),
        ),
        ActivationRecord::new(
            HookEvent::PostToolUse,
            Provider::Codex,
            ActivationResult::Warn,
            70,
            Some("s-codex-2"),
        ),
        ActivationRecord::new(
            HookEvent::Stop,
            Provider::Codex,
            ActivationResult::Allow,
            30,
            Some("s-codex-2"),
        ),
        ActivationRecord::new(
            HookEvent::PreToolUse,
            Provider::Unknown,
            ActivationResult::Allow,
            25,
            None,
        ),
    ];
    for r in &recs {
        record_to_path(&populated, r, MAX_EVIDENCE_ENTRIES, MAX_EVIDENCE_BYTES).expect("write rec");
    }
    let mut f = OpenOptions::new().append(true).open(&populated).unwrap();
    writeln!(f, "{{corrupt json line").unwrap();
    drop(f);

    let sum = summarize_path(&populated);
    assert_eq!(sum["telemetry_status"], "available");
    assert!(sum["telemetry_error"].is_null());
    assert_eq!(sum["evidence_exists"], true);
    assert_eq!(sum["observed_events"], 7);
    assert_eq!(sum["malformed_lines"], 1);
    assert_eq!(sum["unknown_provider_events"], 1);
    assert_eq!(sum["unique_sessions"], 3);
    assert_eq!(sum["providers"]["claude"]["total_events"], 2);
    assert_eq!(sum["providers"]["claude"]["unique_sessions"], 1);
    assert_eq!(sum["providers"]["codex"]["total_events"], 4);
    assert_eq!(sum["providers"]["codex"]["unique_sessions"], 2);
    assert_eq!(
        sum["providers"]["codex"]["missing_events"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        sum["providers"]["claude"]["missing_events"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let serialized = sum.to_string();
    assert!(!serialized.contains("s-claude-1"));
    assert!(!serialized.contains("s-codex-1"));
    assert!(!serialized.contains("provider-activation.jsonl"));

    cleanup_temp_evidence(&populated);
}

#[test]
fn summary_counts_bounded_loop_breaker_errors_without_leaking_secrets() {
    let path = temp_evidence_path("loop_breaker_errors");
    let clean = ActivationRecord::new(
        HookEvent::PostToolUse,
        Provider::Codex,
        ActivationResult::Allow,
        10,
        Some("raw-secret-sid-1"),
    );
    let clean_json = serde_json::to_string(&clean).expect("serialize clean record");
    assert!(!clean_json.contains("loop_breaker_error"));

    let recs = [
        clean,
        ActivationRecord::new(
            HookEvent::PostToolUse,
            Provider::Codex,
            ActivationResult::Allow,
            20,
            Some("raw-secret-sid-2"),
        )
        .with_loop_breaker_error(Some(LoopBreakerError::DbWriteFailed)),
        ActivationRecord::new(
            HookEvent::PostToolUse,
            Provider::Codex,
            ActivationResult::Allow,
            25,
            Some("raw-secret-sid-3"),
        )
        .with_loop_breaker_error(Some(LoopBreakerError::DbOpenFailed)),
        ActivationRecord::new(
            HookEvent::PostToolUse,
            Provider::Codex,
            ActivationResult::Allow,
            30,
            Some("raw-secret-sid-4"),
        )
        .with_loop_breaker_error(Some(LoopBreakerError::from_code(Some(
            "secret_payload_sk_ant_999",
        )))),
    ];
    for r in &recs {
        record_to_path(&path, r, MAX_EVIDENCE_ENTRIES, MAX_EVIDENCE_BYTES).expect("write rec");
    }

    let raw = fs::read_to_string(&path).expect("read evidence");
    assert!(!raw.contains("raw-secret-sid"));
    assert!(!raw.contains("secret_payload_sk_ant_999"));

    let sum = summarize_path(&path);
    assert_eq!(sum["loop_breaker_errors"]["db_write_failed"], 1);
    assert_eq!(sum["loop_breaker_errors"]["db_open_failed"], 1);
    assert_eq!(sum["loop_breaker_errors"]["other"], 1);
    assert_eq!(sum["loop_breaker_errors"].as_object().unwrap().len(), 3);
    let gaps = sum["gaps"].as_array().unwrap();
    assert!(gaps
        .iter()
        .any(|g| g == "loop_breaker_error:db_write_failed:1"));
    assert!(gaps
        .iter()
        .any(|g| g == "loop_breaker_error:db_open_failed:1"));
    assert!(gaps.iter().any(|g| g == "loop_breaker_error:other:1"));

    cleanup_temp_evidence(&path);
}
