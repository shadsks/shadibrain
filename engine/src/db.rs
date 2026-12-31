use rusqlite::{Connection, Result};
use serde_json::{json, Value};
use std::env;
use std::fs;
use std::path::PathBuf;

fn default_home() -> PathBuf {
    env::var("SHADIBRAIN_HOME")
        .or_else(|_| env::var("HOME"))
        .or_else(|_| env::var("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."))
        .join(".shadibrain")
}

fn resolve_db_path() -> PathBuf {
    env::var("SHADIBRAIN_DB_PATH")
        .or_else(|_| env::var("SB_DB_PATH"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| default_home().join("runtime").join("shadibrain.db"))
}

fn configure_pragmas(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "PRAGMA journal_mode=WAL;
         PRAGMA synchronous=NORMAL;
         PRAGMA busy_timeout=5000;
         PRAGMA temp_store=MEMORY;",
    )
}

pub fn init_schema(conn: &Connection) -> Result<()> {
    configure_pragmas(conn)?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS symbols (
            path TEXT NOT NULL,
            name TEXT NOT NULL,
            kind TEXT NOT NULL,
            line INTEGER NOT NULL,
            mtime INTEGER NOT NULL,
            PRIMARY KEY(path, name, line)
        );
        CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);
        CREATE INDEX IF NOT EXISTS idx_symbols_name_nocase ON symbols(name COLLATE NOCASE);

        CREATE TABLE IF NOT EXISTS read_hashes (
            path TEXT PRIMARY KEY,
            sha TEXT NOT NULL,
            turn INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS memory (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            tags TEXT NOT NULL DEFAULT '',
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS ledger (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            status TEXT NOT NULL,
            route TEXT NOT NULL DEFAULT '',
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS telemetry (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            event TEXT NOT NULL,
            tool TEXT NOT NULL,
            decision TEXT NOT NULL,
            source TEXT NOT NULL,
            elapsed_us INTEGER NOT NULL,
            ts INTEGER NOT NULL
        );",
    )
}

pub fn open_db() -> Result<Connection> {
    let path = resolve_db_path();
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let conn = Connection::open(path)?;
    init_schema(&conn)?;
    Ok(conn)
}

#[allow(dead_code)]
pub fn open_in_memory() -> Result<Connection> {
    let conn = Connection::open_in_memory()?;
    init_schema(&conn)?;
    Ok(conn)
}

fn table_count(conn: &Connection, table: &str) -> i64 {
    let sql = format!("SELECT COUNT(*) FROM {table}");
    conn.query_row(&sql, [], |row| row.get(0)).unwrap_or(0)
}

pub fn db_stats(conn: &Connection) -> Value {
    let journal_mode: String = conn
        .query_row("PRAGMA journal_mode;", [], |row| row.get(0))
        .unwrap_or_else(|_| "unknown".to_string());
    let synchronous: i64 = conn
        .query_row("PRAGMA synchronous;", [], |row| row.get(0))
        .unwrap_or(-1);
    let busy_timeout: i64 = conn
        .query_row("PRAGMA busy_timeout;", [], |row| row.get(0))
        .unwrap_or(-1);

    json!({
        "journal_mode": journal_mode,
        "synchronous": synchronous,
        "busy_timeout": busy_timeout,
        "tables": {
            "symbols": table_count(conn, "symbols"),
            "read_hashes": table_count(conn, "read_hashes"),
            "memory": table_count(conn, "memory"),
            "ledger": table_count(conn, "ledger"),
            "telemetry": table_count(conn, "telemetry"),
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_in_memory_schema_init_and_stats() {
        let conn = open_in_memory().expect("open_in_memory should succeed");
        let stats = db_stats(&conn);

        assert_eq!(stats["busy_timeout"], 5000);
        assert_eq!(stats["tables"]["symbols"], 0);
        assert_eq!(stats["tables"]["read_hashes"], 0);
        assert_eq!(stats["tables"]["memory"], 0);
        assert_eq!(stats["tables"]["ledger"], 0);
        assert_eq!(stats["tables"]["telemetry"], 0);

        conn.execute(
            "INSERT INTO memory (key, value, tags, updated_at) VALUES (?1, ?2, ?3, ?4)",
            ("k1", "v1", "tag", 12345i64),
        )
        .expect("insert into memory should succeed");

        let stats_after = db_stats(&conn);
        assert_eq!(stats_after["tables"]["memory"], 1);
    }

    #[test]
    fn test_file_wal_mode() {
        let mut path = env::temp_dir();
        path.push(format!("shadibrain_wal_test_{}.db", std::process::id()));
        let _ = fs::remove_file(&path);

        let conn = Connection::open(&path).expect("open temp db");
        init_schema(&conn).expect("init_schema");
        let stats = db_stats(&conn);
        assert_eq!(
            stats["journal_mode"].as_str().unwrap_or("").to_lowercase(),
            "wal"
        );
        assert_eq!(stats["busy_timeout"], 5000);

        drop(conn);
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(format!("{}-wal", path.display()));
        let _ = fs::remove_file(format!("{}-shm", path.display()));
    }
}
