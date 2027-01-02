use rusqlite::Connection;
use serde_json::{json, Value};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

static TEST_HOME_SEQ: AtomicU64 = AtomicU64::new(0);

struct IsolatedHome {
    root: PathBuf,
}

impl IsolatedHome {
    fn new(label: &str) -> Self {
        let seq = TEST_HOME_SEQ.fetch_add(1, Ordering::Relaxed);
        let root =
            std::env::temp_dir().join(format!("sb_t84c_{label}_{}_{seq}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join(".claude").join("superbrain").join("runtime"))
            .expect("create isolated runtime dir");
        Self { root }
    }

    fn runtime_dir(&self) -> PathBuf {
        self.root.join(".claude").join("superbrain").join("runtime")
    }

    fn telemetry_db(&self) -> PathBuf {
        self.runtime_dir().join("sb-engine-telemetry.db")
    }

    fn activation_path(&self) -> PathBuf {
        self.runtime_dir().join("provider-activation.jsonl")
    }

    fn command(&self) -> Command {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_shadibrain-engine"));
        let home_str = self.root.to_string_lossy().into_owned();
        let db_str = self.root.join("test.db").to_string_lossy().into_owned();
        let act_str = self.activation_path().to_string_lossy().into_owned();
        cmd.current_dir(&self.root)
            .env("HOME", &home_str)
            .env("USERPROFILE", &home_str)
            .env("APPDATA", &home_str)
            .env("LOCALAPPDATA", &home_str)
            .env("TEMP", &home_str)
            .env("TMP", &home_str)
            .env("XDG_CONFIG_HOME", &home_str)
            .env("XDG_DATA_HOME", &home_str)
            .env("SB_DB_PATH", &db_str)
            .env("SHADIBRAIN_DB_PATH", &db_str)
            .env("SB_ACTIVATION_PATH", &act_str);
        cmd
    }

    fn run_post_tool(&self, payload: &Value) -> (i32, Value, String) {
        let mut child = self
            .command()
            .args(["hook", "PostToolUse", "codex"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn sb-engine hook");
        {
            let stdin = child.stdin.as_mut().expect("child stdin");
            stdin
                .write_all(payload.to_string().as_bytes())
                .expect("write hook stdin");
        }
        let out = child.wait_with_output().expect("wait hook child");
        let code = out.status.code().unwrap_or(-1);
        let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
        let stdout = String::from_utf8_lossy(&out.stdout);
        let parsed: Value = serde_json::from_str(stdout.trim())
            .unwrap_or_else(|e| panic!("invalid stdout JSON ({e}): {stdout}"));
        (code, parsed, stderr)
    }

    fn run_activation_summary(&self) -> Value {
        let out = self
            .command()
            .args(["activation", "summary"])
            .output()
            .expect("run activation summary");
        assert!(
            out.status.success(),
            "activation summary failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        serde_json::from_slice(&out.stdout).expect("valid activation summary JSON")
    }
}

impl Drop for IsolatedHome {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn read_loop_and_event_counts(db_path: &Path) -> (i64, i64) {
    let conn = Connection::open(db_path).expect("open private telemetry db");
    let loop_count: i64 = conn
        .query_row(
            "SELECT consecutive_failures FROM loop_state LIMIT 1",
            [],
            |r| r.get(0),
        )
        .expect("query loop_state");
    let event_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM hook_events", [], |r| r.get(0))
        .expect("query hook_events");
    (loop_count, event_count)
}

#[test]
fn contention_db_write_failed_is_observed_without_changing_contract() {
    let home = IsolatedHome::new("write_failed");
    let secret_session = "secret-session-key-t84c-write";
    let secret_payload = "echo secret_payload_t84c_write";
    let fail_payload = json!({
        "session_id": secret_session,
        "tool_name": "Bash",
        "tool_input": { "command": secret_payload },
        "tool_response": { "exit_code": 1, "is_error": true }
    });

    for step in 1..=2 {
        let (code, out, stderr) = home.run_post_tool(&fail_payload);
        assert_eq!(code, 0);
        assert!(
            stderr.is_empty(),
            "unexpected stderr on step {step}: {stderr}"
        );
        assert_eq!(out["decision"], "allow");
        assert_eq!(out["audit_outcome"], "retry_warn");
        assert_eq!(out["loop_breaker"]["consecutive_failures"], step);
        assert!(out["loop_breaker"].get("error").is_none());
    }
    assert_eq!(read_loop_and_event_counts(&home.telemetry_db()), (2, 2));

    let db_path = home.telemetry_db();
    let (tx, rx) = mpsc::channel::<()>();
    let holder = thread::spawn(move || {
        let conn = Connection::open(&db_path).expect("holder open db");
        conn.execute_batch("BEGIN IMMEDIATE;")
            .expect("holder BEGIN IMMEDIATE");
        tx.send(()).expect("signal lock acquired");
        thread::sleep(Duration::from_millis(1600));
        conn.execute_batch("ROLLBACK;").expect("holder ROLLBACK");
    });

    rx.recv_timeout(Duration::from_secs(5))
        .expect("lock holder ready");
    let (code, out, stderr) = home.run_post_tool(&fail_payload);
    holder.join().expect("lock holder finished");

    // Approved T84 local error contract must remain unchanged.
    assert_eq!(code, 0);
    assert!(stderr.is_empty(), "stderr must remain empty: {stderr}");
    assert_eq!(out["decision"], "allow");
    assert_eq!(out["audit_outcome"], "retry_warn");
    assert_eq!(out["loop_breaker"]["action"], "continue");
    assert_eq!(out["loop_breaker"]["consecutive_failures"], 0);
    assert_eq!(out["loop_breaker"]["error"], "db_write_failed");

    // Contended DB receives zero extra writes (loop_state stays 2, hook_events stays 3).
    assert_eq!(read_loop_and_event_counts(&home.telemetry_db()), (2, 3));

    // Bounded-label contention observation recorded outside the contended DB.
    let summary = home.run_activation_summary();
    assert_eq!(summary["observed_events"], 3);
    assert_eq!(
        summary["loop_breaker_errors"]["db_write_failed"], 1,
        "expected bounded db_write_failed observation in summary: {summary}"
    );
    let gaps = summary["gaps"].as_array().expect("gaps array");
    assert!(
        gaps.iter()
            .any(|g| g == "loop_breaker_error:db_write_failed:1"),
        "expected bounded loop_breaker_error gap in summary: {summary}"
    );

    let raw_activation = fs::read_to_string(home.activation_path()).expect("read activation file");
    let summary_text = summary.to_string();
    assert!(!raw_activation.contains(secret_session));
    assert!(!raw_activation.contains(secret_payload));
    assert!(!summary_text.contains(secret_session));
    assert!(!summary_text.contains(secret_payload));
}

#[test]
fn db_open_failed_is_observed_without_changing_contract() {
    let home = IsolatedHome::new("open_failed");
    // Place a directory at the telemetry DB path so open_loop_db() deterministically returns db_open_failed.
    fs::create_dir_all(home.telemetry_db()).expect("create directory at db path");

    let secret_session = "secret-session-key-t84c-open";
    let secret_payload = "echo secret_payload_t84c_open";
    let fail_payload = json!({
        "session_id": secret_session,
        "tool_name": "Bash",
        "tool_input": { "command": secret_payload },
        "tool_response": { "exit_code": 1, "is_error": true }
    });

    let (code, out, stderr) = home.run_post_tool(&fail_payload);
    assert_eq!(code, 0);
    assert!(stderr.is_empty(), "stderr must remain empty: {stderr}");
    assert_eq!(out["decision"], "allow");
    assert_eq!(out["audit_outcome"], "retry_warn");
    assert_eq!(out["loop_breaker"]["action"], "continue");
    assert_eq!(out["loop_breaker"]["consecutive_failures"], 0);
    assert_eq!(out["loop_breaker"]["error"], "db_open_failed");

    let summary = home.run_activation_summary();
    assert_eq!(summary["observed_events"], 1);
    assert_eq!(
        summary["loop_breaker_errors"]["db_open_failed"], 1,
        "expected bounded db_open_failed observation in summary: {summary}"
    );
    let gaps = summary["gaps"].as_array().expect("gaps array");
    assert!(
        gaps.iter()
            .any(|g| g == "loop_breaker_error:db_open_failed:1"),
        "expected bounded db_open_failed gap in summary: {summary}"
    );

    let raw_activation = fs::read_to_string(home.activation_path()).expect("read activation file");
    let summary_text = summary.to_string();
    assert!(!raw_activation.contains(secret_session));
    assert!(!raw_activation.contains(secret_payload));
    assert!(!summary_text.contains(secret_session));
    assert!(!summary_text.contains(secret_payload));
}

#[test]
fn healthy_zero_after_success_is_not_classified_as_loop_breaker_error() {
    let home = IsolatedHome::new("healthy_zero");
    let ok_payload = json!({
        "session_id": "healthy-zero-session",
        "tool_name": "Bash",
        "tool_input": { "command": "cargo check" },
        "tool_response": { "exit_code": 0, "is_error": false }
    });

    let (code, out, stderr) = home.run_post_tool(&ok_payload);
    assert_eq!(code, 0);
    assert!(stderr.is_empty(), "unexpected stderr: {stderr}");
    assert_eq!(out["decision"], "allow");
    assert_eq!(out["audit_outcome"], "ok");
    assert_eq!(out["loop_breaker"]["consecutive_failures"], 0);
    assert!(out["loop_breaker"].get("error").is_none());

    let summary = home.run_activation_summary();
    assert_eq!(summary["observed_events"], 1);
    let errors_obj = summary["loop_breaker_errors"]
        .as_object()
        .expect("loop_breaker_errors object must exist on summary");
    assert!(
        errors_obj.is_empty(),
        "healthy zero must not record any loop_breaker error: {summary}"
    );
    let gaps = summary["gaps"].as_array().expect("gaps array");
    assert!(
        !gaps.iter().any(|g| g
            .as_str()
            .is_some_and(|s| s.starts_with("loop_breaker_error:"))),
        "healthy zero must not emit loop_breaker_error gaps: {summary}"
    );
}
