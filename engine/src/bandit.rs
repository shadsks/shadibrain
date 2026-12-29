use crate::telemetry;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};

fn open_bandit_db() -> rusqlite::Result<Connection> {
    let conn = Connection::open(telemetry::db_path())?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.execute(
        "CREATE TABLE IF NOT EXISTS bandit_arms (
            route TEXT NOT NULL,
            provider TEXT NOT NULL,
            pulls INTEGER NOT NULL DEFAULT 0,
            reward_sum REAL NOT NULL DEFAULT 0.0,
            avg_latency_ms REAL NOT NULL DEFAULT 0.0,
            updated_ts REAL NOT NULL,
            PRIMARY KEY (route, provider)
        )",
        [],
    )?;
    Ok(conn)
}

pub fn record_outcome(route: &str, provider: &str, reward: f64, latency_ms: f64) -> Value {
    let Ok(conn) = open_bandit_db() else {
        return json!({"ok": false, "error": "db_open_failed"});
    };
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);

    let (pulls, rsum, lat): (i64, f64, f64) = conn
        .query_row(
            "SELECT pulls, reward_sum, avg_latency_ms FROM bandit_arms WHERE route = ?1 AND provider = ?2",
            params![route, provider],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap_or((0, 0.0, 0.0));

    let next_pulls = pulls + 1;
    let next_rsum = rsum + reward;
    let next_lat = ((lat * pulls as f64) + latency_ms) / next_pulls as f64;

    let _ = conn.execute(
        "INSERT INTO bandit_arms (route, provider, pulls, reward_sum, avg_latency_ms, updated_ts)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(route, provider) DO UPDATE SET
           pulls = excluded.pulls,
           reward_sum = excluded.reward_sum,
           avg_latency_ms = excluded.avg_latency_ms,
           updated_ts = excluded.updated_ts",
        params![route, provider, next_pulls, next_rsum, next_lat, ts],
    );

    json!({
        "ok": true,
        "route": route,
        "provider": provider,
        "pulls": next_pulls,
        "mean_reward": (next_rsum / next_pulls as f64),
        "avg_latency_ms": next_lat.round()
    })
}

/// Rank providers for a route using UCB1 (zero LLM tokens).
pub fn rank_route(route: &str) -> Value {
    let Ok(conn) = open_bandit_db() else {
        return json!({"route": route, "arms": [], "error": "db_open_failed"});
    };
    let total_pulls: i64 = conn
        .query_row(
            "SELECT COALESCE(SUM(pulls), 0) FROM bandit_arms WHERE route = ?1",
            params![route],
            |r| r.get(0),
        )
        .unwrap_or(0);

    let mut stmt = match conn.prepare(
        "SELECT provider, pulls, reward_sum, avg_latency_ms FROM bandit_arms WHERE route = ?1",
    ) {
        Ok(s) => s,
        Err(_) => return json!({"route": route, "arms": []}),
    };

    let total_f = (total_pulls.max(1)) as f64;
    let mut arms: Vec<(f64, Value)> = Vec::new();
    if let Ok(rows) = stmt.query_map(params![route], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, f64>(2)?,
            r.get::<_, f64>(3)?,
        ))
    }) {
        for row in rows.flatten() {
            let (provider, pulls, rsum, lat) = row;
            let p_f = pulls.max(1) as f64;
            let mean = rsum / p_f;
            let ucb1 = mean + (2.0 * total_f.ln() / p_f).sqrt();
            arms.push((
                ucb1,
                json!({
                    "provider": provider,
                    "pulls": pulls,
                    "mean_reward": (mean * 1000.0).round() / 1000.0,
                    "ucb1": (ucb1 * 1000.0).round() / 1000.0,
                    "avg_latency_ms": lat.round()
                }),
            ));
        }
    }

    arms.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    let ranked: Vec<Value> = arms.into_iter().map(|(_, v)| v).collect();
    let best = ranked
        .first()
        .and_then(|v| v.get("provider"))
        .and_then(Value::as_str)
        .unwrap_or("");

    json!({
        "route": route,
        "total_pulls": total_pulls,
        "best_provider": best,
        "arms": ranked
    })
}
