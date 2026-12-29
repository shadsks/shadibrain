use crate::telemetry;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};

fn open_loop_db() -> rusqlite::Result<Connection> {
    let conn = Connection::open(telemetry::db_path())?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.execute(
        "CREATE TABLE IF NOT EXISTS loop_state (
            session_key TEXT NOT NULL,
            tool_name TEXT NOT NULL,
            consecutive_failures INTEGER NOT NULL DEFAULT 0,
            updated_ts REAL NOT NULL,
            PRIMARY KEY (session_key, tool_name)
        )",
        [],
    )?;
    Ok(conn)
}

/// Pure Blood-mirrored loop breaker check (mirrors policies/loop_breaker.bl).
pub fn check_and_update(
    session_key: &str,
    tool_name: &str,
    failed: bool,
    max_retries: i64,
) -> Value {
    let Ok(conn) = open_loop_db() else {
        return json!({"action": "continue", "consecutive_failures": 0, "error": "db_open_failed"});
    };
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);

    let prev: i64 = conn
        .query_row(
            "SELECT consecutive_failures FROM loop_state WHERE session_key = ?1 AND tool_name = ?2",
            params![session_key, tool_name],
            |r| r.get(0),
        )
        .unwrap_or(0);

    let next = if failed { prev + 1 } else { 0 };
    let _ = conn.execute(
        "INSERT INTO loop_state (session_key, tool_name, consecutive_failures, updated_ts)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(session_key, tool_name) DO UPDATE SET
           consecutive_failures = excluded.consecutive_failures,
           updated_ts = excluded.updated_ts",
        params![session_key, tool_name, next, ts],
    );

    let action = if next >= max_retries {
        "halt:loop_breaker_tripped"
    } else {
        "continue"
    };

    json!({
        "session_key": session_key,
        "tool_name": tool_name,
        "consecutive_failures": next,
        "max_retries": max_retries,
        "action": action
    })
}
