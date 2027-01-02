use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::env;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

fn non_empty(val: Option<String>) -> Option<String> {
    val.filter(|s| !s.trim().is_empty())
}

fn resolve_home_from(
    userprofile: Option<String>,
    home: Option<String>,
    homedrive: Option<String>,
    homepath: Option<String>,
    prefer_windows: bool,
) -> Option<PathBuf> {
    let userprofile = non_empty(userprofile);
    let home = non_empty(home);
    let win_drive_path = match (non_empty(homedrive), non_empty(homepath)) {
        (Some(drive), Some(path)) if path.starts_with('\\') || path.starts_with('/') => {
            Some(format!("{drive}{path}"))
        }
        _ => None,
    };

    let selected = if prefer_windows {
        userprofile.or(home).or(win_drive_path)
    } else {
        home.or(userprofile)
    };

    selected.map(PathBuf::from)
}

fn resolve_db_path_from(
    userprofile: Option<String>,
    home: Option<String>,
    homedrive: Option<String>,
    homepath: Option<String>,
    prefer_windows: bool,
) -> Option<PathBuf> {
    resolve_home_from(userprofile, home, homedrive, homepath, prefer_windows).map(|h| {
        h.join(".claude")
            .join("superbrain")
            .join("runtime")
            .join("sb-engine-telemetry.db")
    })
}

fn resolve_db_path() -> Option<PathBuf> {
    resolve_db_path_from(
        env::var("USERPROFILE").ok(),
        env::var("HOME").ok(),
        env::var("HOMEDRIVE").ok(),
        env::var("HOMEPATH").ok(),
        cfg!(windows),
    )
}

fn fallback_non_cwd_db_path() -> PathBuf {
    env::temp_dir()
        .join(format!("sb-engine-nohome-{}", std::process::id()))
        .join("sb-engine-telemetry.db")
}

pub fn db_path() -> PathBuf {
    resolve_db_path().unwrap_or_else(fallback_non_cwd_db_path)
}

fn open_db() -> rusqlite::Result<(Connection, PathBuf)> {
    let path = resolve_db_path().ok_or_else(|| {
        rusqlite::Error::InvalidPath(PathBuf::from(
            "unable to resolve user home directory; set USERPROFILE or HOME",
        ))
    })?;
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let conn = Connection::open(&path)?;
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
    Ok((conn, path))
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
    if let Ok((conn, _)) = open_db() {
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
    let Ok((conn, path)) = open_db() else {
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
        "db_path": path.to_string_lossy(),
        "total_events": total,
        "blocks": blocks,
        "avg_elapsed_us": avg_us.round()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn telemetry_db_path_resolves_home_when_userprofile_absent_and_avoids_cwd() {
        let resolved = db_path();
        assert!(
            !resolved.starts_with("."),
            "telemetry db_path must never be relative to working directory: {}",
            resolved.display()
        );
        if let Ok(cwd) = env::current_dir() {
            let active_home = resolve_home_from(
                env::var("USERPROFILE").ok(),
                env::var("HOME").ok(),
                env::var("HOMEDRIVE").ok(),
                env::var("HOMEPATH").ok(),
                cfg!(windows),
            );
            if active_home.is_none() {
                assert!(
                    !resolved.starts_with(&cwd),
                    "telemetry db_path must never fall back under cwd {}: {}",
                    cwd.display(),
                    resolved.display()
                );
                assert!(open_db().is_err());
            }
        }
        if non_empty(env::var("USERPROFILE").ok()).is_none() {
            if let Some(home) = non_empty(env::var("HOME").ok()) {
                let expected = PathBuf::from(home)
                    .join(".claude")
                    .join("superbrain")
                    .join("runtime")
                    .join("sb-engine-telemetry.db");
                assert_eq!(resolved, expected);
            }
        }
    }

    #[test]
    fn telemetry_db_path_matrix_windows_unix_and_no_home() {
        // Windows home precedence still uses the host path separator.
        assert_eq!(
            resolve_db_path_from(
                Some(r"C:\Users\User".to_string()),
                None,
                Some("C:".to_string()),
                Some(r"\Users\User".to_string()),
                true,
            ),
            Some(PathBuf::from(if cfg!(windows) {
                r"C:\Users\User\.claude\superbrain\runtime\sb-engine-telemetry.db"
            } else {
                r"C:\Users\User/.claude/superbrain/runtime/sb-engine-telemetry.db"
            }))
        );

        // Windows resolves HOME when USERPROFILE absent/whitespace
        assert_eq!(
            resolve_db_path_from(
                Some("   ".to_string()),
                Some(r"C:\Profiles\HomeOnly".to_string()),
                Some("C:".to_string()),
                Some(r"\Users\Ignored".to_string()),
                true,
            ),
            Some(
                PathBuf::from(r"C:\Profiles\HomeOnly")
                    .join(".claude")
                    .join("superbrain")
                    .join("runtime")
                    .join("sb-engine-telemetry.db")
            )
        );

        // Windows HOMEDRIVE+HOMEPATH fallback when USERPROFILE and HOME absent
        assert_eq!(
            resolve_db_path_from(
                None,
                None,
                Some("D:".to_string()),
                Some(r"\Users\Alt".to_string()),
                true,
            ),
            Some(
                PathBuf::from(r"D:\Users\Alt")
                    .join(".claude")
                    .join("superbrain")
                    .join("runtime")
                    .join("sb-engine-telemetry.db")
            )
        );

        // Drive-relative HOMEPATH rejected
        assert_eq!(
            resolve_db_path_from(
                None,
                None,
                Some("C:".to_string()),
                Some(r"Users\Relative".to_string()),
                true,
            ),
            None
        );

        // Unix resolves HOME
        assert_eq!(
            resolve_db_path_from(None, Some("/home/alice".to_string()), None, None, false,),
            Some(
                PathBuf::from("/home/alice")
                    .join(".claude")
                    .join("superbrain")
                    .join("runtime")
                    .join("sb-engine-telemetry.db")
            )
        );

        // No home vars -> None (open_db refuses to write under working directory)
        assert_eq!(resolve_db_path_from(None, None, None, None, true), None);
        assert_eq!(resolve_db_path_from(None, None, None, None, false), None);

        // Non-CWD fallback path is absolute and under temp_dir
        let fb = fallback_non_cwd_db_path();
        assert!(fb.is_absolute());
        assert!(fb.starts_with(env::temp_dir()));
    }
}
