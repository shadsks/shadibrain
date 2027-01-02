use crate::{db, guards, intel, ledger, loop_breaker, router, telemetry};
use serde_json::{json, Value};

const PROMPT_SECRET_MARKERS: &[(&str, &str)] = &[
    ("BEGIN PRIVATE KEY", "secret_private_key"),
    ("ghp_", "secret_github_pat"),
    ("sk-ant-", "secret_anthropic_key"),
    ("AIzaSy", "secret_google_api_key"),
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

fn is_write_or_edit_tool(tool_name: &str) -> bool {
    let lower = tool_name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "write_file" | "edit_file" | "write" | "edit" | "apply_edits" | "replace_file_content"
    )
}

fn payload_indicates_error(payload: &Value) -> bool {
    if let Some(obj) = payload.as_object() {
        if let Some(code) = obj
            .get("exit_code")
            .or_else(|| obj.get("exit_status"))
            .and_then(Value::as_i64)
        {
            if code != 0 {
                return true;
            }
        }
        if obj
            .get("is_error")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            return true;
        }
        if obj
            .get("error")
            .and_then(Value::as_str)
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
        {
            return true;
        }
    }
    false
}

/// SessionStart lifecycle hook: opens SQLite WAL DB, collects db_stats, open ledger tasks,
/// and account health summary, returning compact JSON + one-line `context` banner.
pub fn handle_session_start(provider: &str) -> Value {
    let health = router::health_summary();
    let healthy_count = health["healthy"].as_array().map(|a| a.len()).unwrap_or(0);
    let total_accounts = health["total"].as_u64().unwrap_or(0);

    let (stats, in_progress_count, total_ledger_count) = match db::open_db() {
        Ok(conn) => {
            let stats = db::db_stats(&conn);
            let in_progress = ledger::list_tasks(&conn, Some("in_progress"))
                .ok()
                .and_then(|v| v["count"].as_u64())
                .unwrap_or(0);
            let all_tasks = ledger::list_tasks(&conn, None)
                .ok()
                .and_then(|v| v["count"].as_u64())
                .unwrap_or(0);
            (stats, in_progress, all_tasks)
        }
        Err(e) => (json!({ "error": e.to_string() }), 0, 0),
    };

    // Mirrors policies/session_boot.bl
    let boot_mode = if in_progress_count >= 5 {
        "full"
    } else {
        "compact"
    };
    let scale = if in_progress_count >= 3 {
        "LARGE"
    } else {
        "SMALL"
    };
    let symbols = stats["tables"]["symbols"].as_i64().unwrap_or(0);

    let context = format!(
        "[sb-engine v{} | provider={} | mode={} | scale={} | ledger={}/{} | symbols={} | pool={}/{}]",
        env!("CARGO_PKG_VERSION"),
        provider,
        boot_mode,
        scale,
        in_progress_count,
        total_ledger_count,
        symbols,
        healthy_count,
        total_accounts
    );

    json!({
        "engine": "sb-engine",
        "event": "SessionStart",
        "provider": provider,
        "decision": "allow",
        "boot_mode": boot_mode,
        "scale": scale,
        "ledger": {
            "in_progress": in_progress_count,
            "total": total_ledger_count
        },
        "db_stats": stats,
        "health": health,
        "context": context
    })
}

fn classify_post_tool(
    failed: bool,
    loop_state: &Value,
) -> (
    &'static str,
    &'static str,
    loop_breaker::LoopBreakerObservation,
) {
    let observation = loop_breaker::observe_response(loop_state);
    if let Some(err) = observation.error {
        loop_breaker::record_observed_error(err);
    }

    // Mirrors policies/post_tool_audit.bl while treating error-zero as unavailable.
    let audit_outcome = if !failed {
        "ok"
    } else if observation.reached_threshold(3) {
        "halt_spiral"
    } else {
        "retry_warn"
    };

    let decision = if audit_outcome == "halt_spiral" {
        "warn"
    } else {
        "allow"
    };
    (audit_outcome, decision, observation)
}

/// PostToolUse lifecycle hook: records telemetry, updates loop_breaker on error,
/// and refreshes symbol index on write/edit tools when path + content are present.
#[allow(dead_code)]
pub fn handle_post_tool(provider: &str, tool_name: &str, payload: &Value) -> Value {
    handle_post_tool_observed(provider, tool_name, payload).0
}

pub(crate) fn handle_post_tool_observed(
    provider: &str,
    tool_name: &str,
    payload: &Value,
) -> (Value, loop_breaker::LoopBreakerObservation) {
    let failed = payload_indicates_error(payload);
    let session_key = extract_str(payload, &["session_key", "session_id"]).unwrap_or(provider);

    let loop_state = loop_breaker::check_and_update(session_key, tool_name, failed, 3);
    let (audit_outcome, decision, observation) = classify_post_tool(failed, &loop_state);

    let mut symbols_indexed: Option<usize> = None;
    if !failed && is_write_or_edit_tool(tool_name) {
        if let (Some(path), Some(content)) = (
            extract_str(payload, &["path", "file_path", "Path", "target"]),
            extract_str(
                payload,
                &["content", "Content", "new_string", "Replacement"],
            ),
        ) {
            if let Ok(conn) = db::open_db() {
                if let Ok(count) = intel::index_file_symbols(&conn, path, content) {
                    symbols_indexed = Some(count);
                }
            }
        }
    }

    telemetry::record_event("PostToolUse", tool_name, decision, "lifecycle:post_tool", 0);

    (
        json!({
            "engine": "sb-engine",
            "event": "PostToolUse",
            "provider": provider,
            "tool_name": tool_name,
            "decision": decision,
            "audit_outcome": audit_outcome,
            "loop_breaker": loop_state,
            "symbols_indexed": symbols_indexed
        }),
        observation,
    )
}

/// PreInvocation lifecycle hook: runs guards::check_budget + router::health_summary
/// and emits a compact Quota Shield advisory when burn >= 85% and web pool is ready.
pub fn handle_pre_invoke(provider: &str, burn_pct: u32) -> Value {
    let health = router::health_summary();
    let pool_ready = health["healthy"]
        .as_array()
        .map(|a| !a.is_empty())
        .unwrap_or(false);

    let budget_verdict = guards::check_budget(burn_pct, pool_ready);

    // Mirrors policies/quota_shield.bl
    let (decision, advisory) = if burn_pct >= 95 && !pool_ready {
        ("block", Some("block:quota_exhausted"))
    } else if burn_pct >= 85 && pool_ready {
        ("warn", Some("advisory:activate_quota_shield"))
    } else {
        ("allow", None)
    };

    json!({
        "engine": "sb-engine",
        "event": "PreInvocation",
        "provider": provider,
        "burn_pct": burn_pct,
        "pool_ready": pool_ready,
        "budget_verdict": budget_verdict,
        "decision": decision,
        "advisory": advisory,
        "health": health
    })
}

/// UserPromptSubmit lifecycle hook: runs DLP prompt hygiene check (mirrors policies/prompt_hygiene.bl).
pub fn handle_user_prompt(payload: &Value) -> Value {
    let raw = extract_str(payload, &["prompt", "text", "message", "content"])
        .map(|s| s.to_string())
        .unwrap_or_else(|| payload.to_string());

    for (marker, code) in PROMPT_SECRET_MARKERS {
        if raw.contains(marker) {
            return json!({
                "engine": "sb-engine",
                "event": "UserPromptSubmit",
                "decision": "block",
                "policy_source": "lifecycle:prompt_hygiene",
                "reason": format!("block:{code} ({marker})")
            });
        }
    }

    json!({
        "engine": "sb-engine",
        "event": "UserPromptSubmit",
        "decision": "allow",
        "policy_source": "lifecycle:prompt_hygiene",
        "reason": "ok"
    })
}

/// Stop lifecycle hook: runs SQLite WAL passive checkpoint and returns compact session telemetry.
pub fn handle_stop(provider: &str) -> Value {
    let checkpoint = match db::open_db() {
        Ok(conn) => {
            let res: rusqlite::Result<(i64, i64, i64)> =
                conn.query_row("PRAGMA wal_checkpoint(PASSIVE);", [], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                });
            match res {
                Ok((busy, log, checkpointed)) => json!({
                    "ok": true,
                    "busy": busy,
                    "log_frames": log,
                    "checkpointed_frames": checkpointed
                }),
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            }
        }
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    };

    let telem = telemetry::summary();

    json!({
        "engine": "sb-engine",
        "event": "Stop",
        "provider": provider,
        "decision": "allow",
        "wal_checkpoint": checkpoint,
        "telemetry": telem
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_session_start_returns_compact_banner() {
        let out = handle_session_start("antigravity");
        assert_eq!(out["event"], "SessionStart");
        assert_eq!(out["provider"], "antigravity");
        assert_eq!(out["decision"], "allow");
        let banner = out["context"].as_str().unwrap_or("");
        assert!(banner.contains("sb-engine"));
        assert!(banner.contains("provider=antigravity"));
    }

    #[test]
    fn test_post_tool_indexes_and_tracks_errors() {
        let ok_payload = json!({
            "session_key": "test_lifecycle_ok",
            "path": "src/sample_lifecycle.rs",
            "content": "pub fn sample_lifecycle_fn() {}"
        });
        let ok_res = handle_post_tool("antigravity", "write_file", &ok_payload);
        assert_eq!(ok_res["event"], "PostToolUse");
        assert_eq!(ok_res["audit_outcome"], "ok");
        assert_eq!(ok_res["decision"], "allow");

        let err_payload = json!({
            "session_key": "test_lifecycle_err",
            "exit_code": 1
        });
        let err_res = handle_post_tool("antigravity", "run_command", &err_payload);
        assert_eq!(err_res["event"], "PostToolUse");
        assert!(matches!(
            err_res["audit_outcome"].as_str(),
            Some("retry_warn") | Some("halt_spiral")
        ));
    }

    #[test]
    fn test_pre_invoke_evaluates_budget_and_shield() {
        let low = handle_pre_invoke("claude", 40);
        assert_eq!(low["event"], "PreInvocation");
        assert_eq!(low["decision"], "allow");
        assert_eq!(low["budget_verdict"], "allow");

        let high = handle_pre_invoke("claude", 96);
        assert_eq!(high["event"], "PreInvocation");
        assert!(matches!(
            high["decision"].as_str(),
            Some("warn") | Some("block")
        ));
    }

    #[test]
    fn test_user_prompt_hygiene_blocks_secrets_and_allows_safe() {
        let safe = handle_user_prompt(&json!({ "prompt": "Refactor the SQLite WAL module" }));
        assert_eq!(safe["decision"], "allow");

        let pem = format!("Please debug this: {}", "BEGIN PRIVATE KEY");
        let blocked_pem = handle_user_prompt(&json!({ "prompt": pem }));
        assert_eq!(blocked_pem["decision"], "block");

        let blocked_gh = handle_user_prompt(&json!({ "prompt": "token ghp_abc123456789" }));
        assert_eq!(blocked_gh["decision"], "block");

        let blocked_ant = handle_user_prompt(&json!({ "prompt": "key sk-ant-api03-xyz" }));
        assert_eq!(blocked_ant["decision"], "block");

        let blocked_goog = handle_user_prompt(&json!({ "prompt": "key AIzaSyDummy123" }));
        assert_eq!(blocked_goog["decision"], "block");
    }

    #[test]
    fn test_classify_post_tool_separates_unavailable_zero_from_healthy_zero() {
        use crate::activation::LoopBreakerError;
        use crate::loop_breaker::{error_counts, LoopCount};

        let before = error_counts();

        let (audit_ok, dec_ok, obs_ok) = classify_post_tool(
            false,
            &json!({"consecutive_failures": 0, "action": "continue"}),
        );
        assert_eq!((audit_ok, dec_ok), ("ok", "allow"));
        assert_eq!(obs_ok.count, LoopCount::Available(0));
        assert_eq!(obs_ok.error, None);

        let (audit_write, dec_write, obs_write) = classify_post_tool(
            true,
            &json!({"action": "continue", "consecutive_failures": 0, "error": "db_write_failed"}),
        );
        assert_eq!((audit_write, dec_write), ("retry_warn", "allow"));
        assert_eq!(obs_write.count, LoopCount::Unavailable);
        assert_eq!(obs_write.error, Some(LoopBreakerError::DbWriteFailed));

        let (audit_open, dec_open, obs_open) = classify_post_tool(
            true,
            &json!({"action": "continue", "consecutive_failures": 0, "error": "db_open_failed"}),
        );
        assert_eq!((audit_open, dec_open), ("retry_warn", "allow"));
        assert_eq!(obs_open.count, LoopCount::Unavailable);
        assert_eq!(obs_open.error, Some(LoopBreakerError::DbOpenFailed));

        let (audit_other, dec_other, obs_other) = classify_post_tool(
            true,
            &json!({"action": "continue", "consecutive_failures": 0, "error": "unexpected_raw_secret"}),
        );
        assert_eq!((audit_other, dec_other), ("retry_warn", "allow"));
        assert_eq!(obs_other.count, LoopCount::Unavailable);
        assert_eq!(obs_other.error, Some(LoopBreakerError::Other));

        let (audit_halt, dec_halt, obs_halt) = classify_post_tool(
            true,
            &json!({"consecutive_failures": 3, "action": "halt:loop_breaker_tripped"}),
        );
        assert_eq!((audit_halt, dec_halt), ("halt_spiral", "warn"));
        assert_eq!(obs_halt.count, LoopCount::Available(3));
        assert_eq!(obs_halt.error, None);

        let after = error_counts();
        assert_eq!(after.db_write_failed - before.db_write_failed, 1);
        assert_eq!(after.db_open_failed - before.db_open_failed, 1);
        assert_eq!(after.other - before.other, 1);
    }

    #[test]
    fn test_stop_checkpoints_wal_and_returns_telemetry() {
        let out = handle_stop("antigravity");
        assert_eq!(out["event"], "Stop");
        assert_eq!(out["provider"], "antigravity");
        assert_eq!(out["decision"], "allow");
        assert!(out["wal_checkpoint"].is_object());
        assert!(out["telemetry"].is_object());
    }
}
