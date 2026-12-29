use rusqlite::{params, Connection, Result};
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};

fn ensure_table(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS ledger (
            id TEXT PRIMARY KEY,
            title TEXT,
            status TEXT,
            route TEXT,
            updated_at INTEGER
        );",
    )
}

fn unix_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn next_id(conn: &Connection) -> Result<String> {
    ensure_table(conn)?;
    let mut stmt = conn.prepare("SELECT id FROM ledger")?;
    let ids = stmt.query_map([], |row| row.get::<_, String>(0))?;

    let mut max_n: u64 = 0;
    for id_res in ids {
        let id = id_res?;
        if let Some(rest) = id.strip_prefix('T') {
            if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
                if let Ok(n) = rest.parse::<u64>() {
                    if n > max_n {
                        max_n = n;
                    }
                }
            }
        }
    }

    Ok(format!("T{}", max_n + 1))
}

pub fn set_task(
    conn: &Connection,
    id: &str,
    title: &str,
    status: &str,
    route: &str,
) -> Result<Value> {
    ensure_table(conn)?;
    let now = unix_now();
    conn.execute(
        "INSERT INTO ledger (id, title, status, route, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(id) DO UPDATE SET
             title = excluded.title,
             status = excluded.status,
             route = excluded.route,
             updated_at = excluded.updated_at",
        params![id, title, status, route, now],
    )?;

    Ok(json!({
        "ok": true,
        "id": id,
        "title": title,
        "status": status,
        "route": route,
        "updated_at": now
    }))
}

pub fn list_tasks(conn: &Connection, status_filter: Option<&str>) -> Result<Value> {
    ensure_table(conn)?;
    let mut tasks = Vec::new();

    if let Some(filter) = status_filter.filter(|s| !s.is_empty()) {
        let mut stmt = conn.prepare(
            "SELECT id, title, status, route, updated_at
             FROM ledger
             WHERE status = ?1
             ORDER BY updated_at DESC, id ASC",
        )?;
        let rows = stmt.query_map(params![filter], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "title": row.get::<_, Option<String>>(1)?,
                "status": row.get::<_, Option<String>>(2)?,
                "route": row.get::<_, Option<String>>(3)?,
                "updated_at": row.get::<_, Option<i64>>(4)?
            }))
        })?;
        for r in rows {
            tasks.push(r?);
        }
    } else {
        let mut stmt = conn.prepare(
            "SELECT id, title, status, route, updated_at
             FROM ledger
             ORDER BY updated_at DESC, id ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "title": row.get::<_, Option<String>>(1)?,
                "status": row.get::<_, Option<String>>(2)?,
                "route": row.get::<_, Option<String>>(3)?,
                "updated_at": row.get::<_, Option<i64>>(4)?
            }))
        })?;
        for r in rows {
            tasks.push(r?);
        }
    }

    Ok(json!({
        "count": tasks.len(),
        "tasks": tasks
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ledger_next_set_and_list() {
        let conn = Connection::open_in_memory().unwrap();

        assert_eq!(next_id(&conn).unwrap(), "T1");

        let t1 = set_task(&conn, "T1", "Build router", "in_progress", "edit").unwrap();
        assert_eq!(t1["ok"], true);
        assert_eq!(t1["id"], "T1");

        assert_eq!(next_id(&conn).unwrap(), "T2");

        set_task(&conn, "T2", "Write tests", "done", "tests").unwrap();
        set_task(&conn, "T1b", "Follow-up", "open", "small-edit").unwrap();
        assert_eq!(next_id(&conn).unwrap(), "T3");

        // Update existing task T1
        set_task(&conn, "T1", "Build router v2", "done", "edit").unwrap();

        let all = list_tasks(&conn, None).unwrap();
        assert_eq!(all["count"], 3);

        let done = list_tasks(&conn, Some("done")).unwrap();
        assert_eq!(done["count"], 2);

        let open = list_tasks(&conn, Some("open")).unwrap();
        assert_eq!(open["count"], 1);
        assert_eq!(open["tasks"][0]["id"], "T1b");
    }
}
