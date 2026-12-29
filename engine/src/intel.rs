use rusqlite::{params, Connection, Result};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::time::{SystemTime, UNIX_EPOCH};

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn fnv1a_64_hex(data: &[u8]) -> String {
    const OFFSET_BASIS: u64 = 0xcbf29ce484222325;
    const PRIME: u64 = 0x100000001b3;
    let mut hash = OFFSET_BASIS;
    for &b in data {
        hash ^= b as u64;
        hash = hash.wrapping_mul(PRIME);
    }
    format!("{hash:016x}")
}

pub fn check_read_dedup(conn: &Connection, path: &str, content: &str, turn: i64) -> Value {
    let sha = fnv1a_64_hex(content.as_bytes());
    let ts = now_unix();

    let existing: Option<(String, i64)> = conn
        .query_row(
            "SELECT sha, turn FROM read_hashes WHERE path = ?1",
            params![path],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .ok();

    if let Some((prev_sha, prev_turn)) = existing {
        if prev_sha == sha {
            return json!({
                "unchanged": true,
                "since_turn": prev_turn,
            });
        }
    }

    let _ = conn.execute(
        "INSERT INTO read_hashes (path, sha, turn, updated_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(path) DO UPDATE SET
            sha = excluded.sha,
            turn = excluded.turn,
            updated_at = excluded.updated_at",
        params![path, sha, turn, ts],
    );

    json!({
        "unchanged": false,
        "turn": turn,
    })
}

fn extract_ident(rest: &str) -> Option<&str> {
    let trimmed = rest.trim_start();
    let end = trimmed
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .unwrap_or(trimmed.len());
    if end == 0 {
        None
    } else {
        Some(&trimmed[..end])
    }
}

fn extract_symbol_from_line(line: &str) -> Option<(&str, &'static str)> {
    let trimmed = line.trim_start();
    const PATTERNS: &[(&str, &str)] = &[
        ("export async function ", "function"),
        ("export function ", "function"),
        ("export const ", "const"),
        ("pub async fn ", "fn"),
        ("pub fn ", "fn"),
        ("async fn ", "fn"),
        ("fn ", "fn"),
        ("pub struct ", "struct"),
        ("struct ", "struct"),
        ("pub enum ", "enum"),
        ("enum ", "enum"),
        ("async def ", "def"),
        ("def ", "def"),
        ("class ", "class"),
        ("async function ", "function"),
        ("function ", "function"),
    ];

    for &(prefix, kind) in PATTERNS {
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            if let Some(name) = extract_ident(rest) {
                return Some((name, kind));
            }
        }
    }
    None
}

pub fn index_file_symbols(conn: &Connection, path: &str, content: &str) -> Result<usize> {
    let mtime = now_unix();
    conn.execute("DELETE FROM symbols WHERE path = ?1", params![path])?;

    let mut stmt = conn.prepare(
        "INSERT OR REPLACE INTO symbols (path, name, kind, line, mtime)
         VALUES (?1, ?2, ?3, ?4, ?5)",
    )?;

    let mut count = 0usize;
    for (idx, line) in content.lines().enumerate() {
        if let Some((name, kind)) = extract_symbol_from_line(line) {
            let line_num = (idx + 1) as i64;
            stmt.execute(params![path, name, kind, line_num, mtime])?;
            count += 1;
        }
    }
    Ok(count)
}

pub fn query_symbol(conn: &Connection, query: &str) -> Value {
    let pattern = format!("%{query}%");
    let mut stmt = match conn.prepare(
        "SELECT path, name, kind, line
         FROM symbols
         WHERE name LIKE ?1
         ORDER BY CASE WHEN name = ?2 THEN 0 ELSE 1 END, path, line
         LIMIT 100",
    ) {
        Ok(s) => s,
        Err(_) => return json!([]),
    };

    let rows = match stmt.query_map(params![pattern, query], |row| {
        Ok(json!({
            "path": row.get::<_, String>(0)?,
            "name": row.get::<_, String>(1)?,
            "kind": row.get::<_, String>(2)?,
            "line": row.get::<_, i64>(3)?,
        }))
    }) {
        Ok(r) => r,
        Err(_) => return json!([]),
    };

    let items: Vec<Value> = rows.filter_map(|r| r.ok()).collect();
    Value::Array(items)
}

pub fn blast_radius(conn: &Connection, symbol: &str) -> Value {
    let mut files = BTreeSet::new();
    let pattern = format!("%{symbol}%");

    if let Ok(mut stmt) = conn
        .prepare("SELECT DISTINCT path FROM symbols WHERE name = ?1 OR name LIKE ?2 ORDER BY path")
    {
        if let Ok(rows) = stmt.query_map(params![symbol, pattern], |row| row.get::<_, String>(0)) {
            for path in rows.flatten() {
                files.insert(path);
            }
        }
    }

    let file_list: Vec<String> = files.into_iter().collect();
    json!({
        "symbol": symbol,
        "count": file_list.len(),
        "files": file_list,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_conn() -> Connection {
        let conn = Connection::open_in_memory().expect("open in memory");
        conn.execute_batch(
            "CREATE TABLE symbols (
                path TEXT NOT NULL,
                name TEXT NOT NULL,
                kind TEXT NOT NULL,
                line INTEGER NOT NULL,
                mtime INTEGER NOT NULL,
                PRIMARY KEY(path, name, line)
            );
            CREATE TABLE read_hashes (
                path TEXT PRIMARY KEY,
                sha TEXT NOT NULL,
                turn INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );",
        )
        .expect("init test schema");
        conn
    }

    #[test]
    fn test_read_dedup() {
        let conn = test_conn();
        let r1 = check_read_dedup(&conn, "src/a.rs", "fn main() {}", 1);
        assert_eq!(r1["unchanged"], false);
        assert_eq!(r1["turn"], 1);

        let r2 = check_read_dedup(&conn, "src/a.rs", "fn main() {}", 2);
        assert_eq!(r2["unchanged"], true);
        assert_eq!(r2["since_turn"], 1);

        let r3 = check_read_dedup(&conn, "src/a.rs", "fn main() { println!(\"hi\"); }", 3);
        assert_eq!(r3["unchanged"], false);
        assert_eq!(r3["turn"], 3);
    }

    #[test]
    fn test_index_query_and_blast_radius() {
        let conn = test_conn();
        let rust_src = "pub struct Engine {}\npub fn run_engine() {}\nenum Mode { Fast }\n";
        let py_src = "class EngineRunner:\n    def run_engine_py(self):\n        pass\n";
        let js_src =
            "export function initApp() {}\nexport const API_URL = 'x';\nfunction helper() {}\n";

        assert_eq!(
            index_file_symbols(&conn, "src/engine.rs", rust_src).unwrap(),
            3
        );
        assert_eq!(
            index_file_symbols(&conn, "scripts/run.py", py_src).unwrap(),
            2
        );
        assert_eq!(index_file_symbols(&conn, "web/app.ts", js_src).unwrap(), 3);

        let q = query_symbol(&conn, "run_engine");
        let arr = q.as_array().expect("query_symbol returns array");
        assert_eq!(arr.len(), 2);
        assert_eq!(arr[0]["name"], "run_engine");
        assert_eq!(arr[0]["path"], "src/engine.rs");
        assert_eq!(arr[0]["line"], 2);

        let br = blast_radius(&conn, "Engine");
        assert_eq!(br["count"], 2);
        let files = br["files"].as_array().unwrap();
        assert_eq!(files.len(), 2);
    }
}
