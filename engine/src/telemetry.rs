use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

pub fn db_path() -> PathBuf {
    if let Ok(sb) = std::env::var("SHADIBRAIN_HOME") {
        if !sb.trim().is_empty() {
            return PathBuf::from(sb).join("runtime").join("shadibrain-telemetry.db");
        }
    }
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home)
        .join(".claude")
        .join("shadibrain")
        .join("runtime")
        .join("shadibrain-telemetry.db")
}

fn open_db() -> rusqlite::Result<Connection> {
    let path = db_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let conn = Connection::open(path)?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    conn.execute(
        "CREATE TABLE IF NOT EXISTS hook_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts REAL NOT NULL,
            event TEXT NOT NULL,
            tool_name TEXT NOT NULL,
            decision TEXT NOT NULL,
            policy_source TEXT NOT NULL,
            elapsed_us INTEGER NOT NULL
        )",
        [],
    )?;
    Ok(conn)
}

pub fn record_event(
    event: &str,
    tool_name: &str,
    decision: &str,
    policy_source: &str,
    elapsed_us: u128,
) {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);
    if let Ok(conn) = open_db() {
        let _ = conn.execute(
            "INSERT INTO hook_events (ts, event, tool_name, decision, policy_source, elapsed_us)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                ts,
                event,
                tool_name,
                decision,
                policy_source,
                elapsed_us as i64
            ],
        );
    }
}

pub fn summary() -> Value {
    let Ok(conn) = open_db() else {
        return json!({"error": "failed to open telemetry db"});
    };
    let total: i64 = conn
        .query_row("SELECT COUNT(*) FROM hook_events", [], |r| r.get(0))
        .unwrap_or(0);
    let blocks: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM hook_events WHERE decision = 'block'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let avg_us: f64 = conn
        .query_row(
            "SELECT COALESCE(AVG(elapsed_us), 0.0) FROM hook_events",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0.0);
    json!({
        "db_path": db_path().to_string_lossy(),
        "total_events": total,
        "blocks": blocks,
        "avg_elapsed_us": avg_us.round()
    })
}
