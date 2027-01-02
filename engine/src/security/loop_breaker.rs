use crate::activation::LoopBreakerError;
use crate::telemetry;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

static DB_OPEN_FAILED_COUNT: AtomicU64 = AtomicU64::new(0);
static DB_WRITE_FAILED_COUNT: AtomicU64 = AtomicU64::new(0);
static OTHER_ERROR_COUNT: AtomicU64 = AtomicU64::new(0);

/// Distinguishes a valid loop failure count (including healthy 0) from an unavailable count on error.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoopCount {
    Available(i64),
    Unavailable,
}

/// Single-pass observation of an existing `loop_breaker` response.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LoopBreakerObservation {
    pub count: LoopCount,
    pub error: Option<LoopBreakerError>,
}

impl LoopBreakerObservation {
    /// Returns true only when an available count reached `threshold`.
    #[must_use]
    pub const fn reached_threshold(self, threshold: i64) -> bool {
        matches!(self.count, LoopCount::Available(n) if n >= threshold)
    }
}

/// Process-local bounded error counts for `loop_breaker` failures (zero DB writes).
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LoopBreakerErrorCounts {
    pub db_open_failed: u64,
    pub db_write_failed: u64,
    pub other: u64,
}

/// Observes an existing `loop_breaker` JSON response once without mutating it or touching the DB.
/// When `error` is present, `consecutive_failures == 0` is classified as `LoopCount::Unavailable`.
#[must_use]
pub fn observe_response(loop_state: &Value) -> LoopBreakerObservation {
    let error = loop_state
        .get("error")
        .map(|v| LoopBreakerError::from_code(v.as_str()));
    let count = if error.is_some() {
        LoopCount::Unavailable
    } else {
        match loop_state
            .get("consecutive_failures")
            .and_then(Value::as_i64)
        {
            Some(n) => LoopCount::Available(n),
            None => LoopCount::Unavailable,
        }
    };
    LoopBreakerObservation { count, error }
}

/// Records one bounded `loop_breaker` error label in memory (zero payloads, zero DB writes).
pub fn record_observed_error(error: LoopBreakerError) {
    match error {
        LoopBreakerError::DbOpenFailed => {
            DB_OPEN_FAILED_COUNT.fetch_add(1, Ordering::Relaxed);
        }
        LoopBreakerError::DbWriteFailed => {
            DB_WRITE_FAILED_COUNT.fetch_add(1, Ordering::Relaxed);
        }
        LoopBreakerError::Other => {
            OTHER_ERROR_COUNT.fetch_add(1, Ordering::Relaxed);
        }
    }
}

/// Returns the current process-local bounded `loop_breaker` error counters.
#[allow(dead_code)]
#[must_use]
pub fn error_counts() -> LoopBreakerErrorCounts {
    LoopBreakerErrorCounts {
        db_open_failed: DB_OPEN_FAILED_COUNT.load(Ordering::Relaxed),
        db_write_failed: DB_WRITE_FAILED_COUNT.load(Ordering::Relaxed),
        other: OTHER_ERROR_COUNT.load(Ordering::Relaxed),
    }
}

fn open_loop_db() -> rusqlite::Result<Connection> {
    let conn = Connection::open(telemetry::db_path())?;
    conn.busy_timeout(Duration::ZERO)?;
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
    let digest = crate::activation::sha256(format!("sb-loop-v1\0{session_key}").as_bytes());
    let session_key = digest
        .iter()
        .fold(String::with_capacity(64), |mut key, byte| {
            use std::fmt::Write;
            write!(key, "{byte:02x}").expect("writing to a String cannot fail");
            key
        });
    let next = match count_with_budget(&session_key, tool_name, failed) {
        Ok(next) => next,
        Err(error) => {
            return json!({"action": "continue", "consecutive_failures": 0, "error": error});
        }
    };

    let action = if crate::blood::retry(next, max_retries) {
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

// WAL setup can return BUSY without invoking SQLite's busy handler.
// Retry the entire rolled-back attempt under one shared deadline.
fn count_with_budget(session: &str, tool: &str, failed: bool) -> Result<i64, &'static str> {
    const BUDGET: Duration = Duration::from_millis(1500);
    const BACKOFF: Duration = Duration::from_millis(10);
    let deadline = Instant::now() + BUDGET;
    let mut phase = "db_open_failed";
    while Instant::now() < deadline {
        phase = "db_open_failed";
        let result = match open_loop_db() {
            Err(err) => Err(err),
            Ok(conn) => {
                phase = "db_write_failed";
                let ts = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_secs_f64())
                    .unwrap_or(0.0);
                if Instant::now() >= deadline {
                    return Err(phase);
                }
                update_counter(conn, session, tool, failed, ts)
            }
        };
        match result {
            Ok(count) => return Ok(count),
            Err(err)
                if matches!(
                    err.sqlite_error_code(),
                    Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
                ) =>
            {
                std::thread::sleep(BACKOFF.min(deadline.saturating_duration_since(Instant::now())))
            }
            Err(_) => break,
        }
    }
    Err(phase)
}

fn update_counter(
    mut conn: Connection,
    session_key: &str,
    tool_name: &str,
    failed: bool,
    ts: f64,
) -> rusqlite::Result<i64> {
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let next = tx.query_row(
        "INSERT INTO loop_state (session_key, tool_name, consecutive_failures, updated_ts)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(session_key, tool_name) DO UPDATE SET
           consecutive_failures = CASE WHEN excluded.consecutive_failures = 1
             THEN loop_state.consecutive_failures + 1 ELSE 0 END,
           updated_ts = excluded.updated_ts
         RETURNING consecutive_failures",
        params![session_key, tool_name, failed, ts],
        |row| row.get::<_, i64>(0),
    )?;
    tx.commit()?;
    Ok(next)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn observe_response_distinguishes_healthy_zero_from_error_unavailable_zero() {
        let healthy_zero = json!({
            "session_key": "0000",
            "tool_name": "Bash",
            "consecutive_failures": 0,
            "max_retries": 3,
            "action": "continue"
        });
        let obs_ok = observe_response(&healthy_zero);
        assert_eq!(obs_ok.count, LoopCount::Available(0));
        assert_eq!(obs_ok.error, None);
        assert!(!obs_ok.reached_threshold(3));

        let healthy_trip = json!({
            "consecutive_failures": 3,
            "action": "halt:loop_breaker_tripped"
        });
        let obs_trip = observe_response(&healthy_trip);
        assert_eq!(obs_trip.count, LoopCount::Available(3));
        assert_eq!(obs_trip.error, None);
        assert!(obs_trip.reached_threshold(3));

        let write_err = json!({
            "action": "continue",
            "consecutive_failures": 0,
            "error": "db_write_failed"
        });
        let obs_write = observe_response(&write_err);
        assert_eq!(obs_write.count, LoopCount::Unavailable);
        assert_eq!(obs_write.error, Some(LoopBreakerError::DbWriteFailed));
        assert!(!obs_write.reached_threshold(3));

        let open_err = json!({
            "action": "continue",
            "consecutive_failures": 0,
            "error": "db_open_failed"
        });
        let obs_open = observe_response(&open_err);
        assert_eq!(obs_open.count, LoopCount::Unavailable);
        assert_eq!(obs_open.error, Some(LoopBreakerError::DbOpenFailed));
    }

    #[test]
    fn observe_response_maps_unknown_and_malformed_errors_to_bounded_other() {
        for bad in [
            json!("sqlite_secret_session_sk_ant_999"),
            json!(""),
            json!(null),
            json!(false),
            json!(42),
        ] {
            let resp = json!({
                "action": "continue",
                "consecutive_failures": 0,
                "error": bad
            });
            let obs = observe_response(&resp);
            assert_eq!(obs.count, LoopCount::Unavailable);
            assert_eq!(obs.error, Some(LoopBreakerError::Other));
            assert_eq!(obs.error.unwrap().as_str(), "other");
        }
    }

    #[test]
    fn bounded_error_counters_increment_per_label_without_db_writes() {
        let before = error_counts();
        record_observed_error(LoopBreakerError::DbOpenFailed);
        record_observed_error(LoopBreakerError::DbWriteFailed);
        record_observed_error(LoopBreakerError::DbWriteFailed);
        record_observed_error(LoopBreakerError::Other);
        let after = error_counts();

        assert_eq!(after.db_open_failed - before.db_open_failed, 1);
        assert_eq!(after.db_write_failed - before.db_write_failed, 2);
        assert_eq!(after.other - before.other, 1);
    }
}
