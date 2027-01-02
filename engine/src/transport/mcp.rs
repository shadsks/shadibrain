use crate::{bandit, db, guards, intel, ledger, loop_breaker, policy, router, telemetry};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};

pub fn serve_stdio() {
    let stdin = io::stdin();
    let mut stdout = io::stdout();
    let mut cached_db: Option<Connection> = None;

    for line in stdin.lock().lines().map_while(Result::ok) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(req) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let id = req.get("id").cloned().unwrap_or(Value::Null);
        let method = req.get("method").and_then(Value::as_str).unwrap_or("");

        let result = match method {
            "initialize" => json!({
                "protocolVersion": "2024-11-05",
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "sb-engine", "version": env!("CARGO_PKG_VERSION") }
            }),
            "notifications/initialized" => continue,
            "tools/list" => json!({
                "tools": [
                    {
                        "name": "sb_engine_status",
                        "description": "Return sb-engine version, Blood Wasm status, and fallback mode.",
                        "inputSchema": { "type": "object", "properties": {} }
                    },
                    {
                        "name": "sb_engine_telemetry",
                        "description": "Return SQLite WAL hook telemetry summary (total events, blocks, avg latency).",
                        "inputSchema": { "type": "object", "properties": {} }
                    },
                    {
                        "name": "sb_engine_check_dlp",
                        "description": "Run zero-token DLP/policy check on a text payload.",
                        "inputSchema": {
                            "type": "object",
                            "properties": { "text": { "type": "string" } },
                            "required": ["text"]
                        }
                    },
                    {
                        "name": "sb_engine_loop_check",
                        "description": "Update and evaluate the SQLite-backed loop breaker for a session/tool.",
                        "inputSchema": {
                            "type": "object",
                            "properties": {
                                "session_key": { "type": "string" },
                                "tool_name": { "type": "string" },
                                "failed": { "type": "boolean" },
                                "max_retries": { "type": "integer" }
                            },
                            "required": ["session_key", "tool_name", "failed"]
                        }
                    },
                    {
                        "name": "sb_engine_bandit_record",
                        "description": "Record a T3 route outcome into the UCB1 bandit router.",
                        "inputSchema": {
                            "type": "object",
                            "properties": {
                                "route": { "type": "string" },
                                "provider": { "type": "string" },
                                "reward": { "type": "number" },
                                "latency_ms": { "type": "number" }
                            },
                            "required": ["route", "provider", "reward"]
                        }
                    },
                    {
                        "name": "sb_engine_bandit_rank",
                        "description": "Rank providers for a route using UCB1 from live SQLite telemetry.",
                        "inputSchema": {
                            "type": "object",
                            "properties": { "route": { "type": "string" } },
                            "required": ["route"]
                        }
                    },
                    {
                        "name": "sb_engine_guard",
                        "description": "Evaluate all deterministic guards (DLP, bash_safety, approval_gate, design_unslop).",
                        "inputSchema": {
                            "type": "object",
                            "properties": {
                                "event": { "type": "string" },
                                "tool_name": { "type": "string" },
                                "payload": { "type": "object" }
                            },
                            "required": ["payload"]
                        }
                    },
                    {
                        "name": "sb_engine_query",
                        "description": "Query indexed symbols by name in SQLite WAL.",
                        "inputSchema": {
                            "type": "object",
                            "properties": { "symbol": { "type": "string" } },
                            "required": ["symbol"]
                        }
                    },
                    {
                        "name": "sb_engine_blast",
                        "description": "Compute symbol blast radius across indexed files.",
                        "inputSchema": {
                            "type": "object",
                            "properties": { "symbol": { "type": "string" } },
                            "required": ["symbol"]
                        }
                    },
                    {
                        "name": "sb_engine_route",
                        "description": "Resolve optimal provider for a route given quota burn percentage.",
                        "inputSchema": {
                            "type": "object",
                            "properties": {
                                "route": { "type": "string" },
                                "burn_pct": { "type": "integer" }
                            },
                            "required": ["route"]
                        }
                    },
                    {
                        "name": "sb_engine_ledger",
                        "description": "Manage shared task ledger (next, list, set).",
                        "inputSchema": {
                            "type": "object",
                            "properties": {
                                "action": { "type": "string", "enum": ["next", "list", "set"] },
                                "id": { "type": "string" },
                                "title": { "type": "string" },
                                "status": { "type": "string" },
                                "route": { "type": "string" }
                            },
                            "required": ["action"]
                        }
                    },
                    {
                        "name": "sb_engine_db_stats",
                        "description": "Return unified SQLite WAL database stats and table counts.",
                        "inputSchema": { "type": "object", "properties": {} }
                    }
                ]
            }),
            "tools/call" => {
                handle_tool_call_with_db(req.get("params").unwrap_or(&Value::Null), &mut cached_db)
            }
            _ => json!({ "error": format!("unknown method: {method}") }),
        };

        let resp = json!({ "jsonrpc": "2.0", "id": id, "result": result });
        let _ = writeln!(stdout, "{}", resp);
        let _ = stdout.flush();
    }
}

fn get_or_open_db(slot: &mut Option<Connection>) -> Result<&Connection, rusqlite::Error> {
    if slot.is_none() {
        *slot = Some(db::open_db()?);
    }
    Ok(slot.as_ref().expect("db connection initialized"))
}

#[allow(dead_code)]
fn handle_tool_call(params: &Value) -> Value {
    let mut slot = None;
    handle_tool_call_with_db(params, &mut slot)
}

fn handle_tool_call_with_db(params: &Value, db_slot: &mut Option<Connection>) -> Value {
    let name = params.get("name").and_then(Value::as_str).unwrap_or("");
    let args = params.get("arguments").unwrap_or(&Value::Null);
    let data = match name {
        "sb_engine_status" => json!({
            "engine": "sb-engine",
            "version": env!("CARGO_PKG_VERSION"),
            "blood_wasm_loaded": policy::blood_wasm_available(),
            "fallback": "rust-deterministic"
        }),
        "sb_engine_telemetry" => telemetry::summary(),
        "sb_engine_check_dlp" => {
            let v = policy::evaluate_hook("MCP", "sb_engine_check_dlp", args);
            json!({ "decision": v.decision, "policy_source": v.source, "reason": v.reason })
        }
        "sb_engine_loop_check" => {
            let sk = args
                .get("session_key")
                .and_then(Value::as_str)
                .unwrap_or("default");
            let tn = args
                .get("tool_name")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            let failed = args.get("failed").and_then(Value::as_bool).unwrap_or(false);
            let max_r = args.get("max_retries").and_then(Value::as_i64).unwrap_or(3);
            loop_breaker::check_and_update(sk, tn, failed, max_r)
        }
        "sb_engine_bandit_record" => {
            let route = args.get("route").and_then(Value::as_str).unwrap_or("build");
            let prov = args
                .get("provider")
                .and_then(Value::as_str)
                .unwrap_or("antigravity");
            let reward = args.get("reward").and_then(Value::as_f64).unwrap_or(1.0);
            let lat = args
                .get("latency_ms")
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            bandit::record_outcome(route, prov, reward, lat)
        }
        "sb_engine_bandit_rank" => {
            let route = args.get("route").and_then(Value::as_str).unwrap_or("build");
            bandit::rank_route(route)
        }
        "sb_engine_guard" => {
            let event = args
                .get("event")
                .and_then(Value::as_str)
                .unwrap_or("PreToolUse");
            let tool_name = args
                .get("tool_name")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            let payload = args.get("payload").unwrap_or(args);
            let v = guards::evaluate_all(event, tool_name, payload);
            json!({ "decision": v.decision, "policy_source": v.source, "reason": v.reason })
        }
        "sb_engine_query" => {
            let symbol = args.get("symbol").and_then(Value::as_str).unwrap_or("");
            match get_or_open_db(db_slot) {
                Ok(conn) => intel::query_symbol(conn, symbol),
                Err(e) => json!({ "error": e.to_string() }),
            }
        }
        "sb_engine_blast" => {
            let symbol = args.get("symbol").and_then(Value::as_str).unwrap_or("");
            match get_or_open_db(db_slot) {
                Ok(conn) => intel::blast_radius(conn, symbol),
                Err(e) => json!({ "error": e.to_string() }),
            }
        }
        "sb_engine_route" => {
            let route = args.get("route").and_then(Value::as_str).unwrap_or("build");
            let burn_pct = args.get("burn_pct").and_then(Value::as_u64).unwrap_or(0) as u32;
            router::resolve_route(route, burn_pct)
        }
        "sb_engine_ledger" => {
            let action = args.get("action").and_then(Value::as_str).unwrap_or("list");
            match get_or_open_db(db_slot) {
                Ok(conn) => match action {
                    "next" => match ledger::next_id(conn) {
                        Ok(id) => json!({ "next_id": id }),
                        Err(e) => json!({ "error": e.to_string() }),
                    },
                    "list" => {
                        let status = args.get("status").and_then(Value::as_str);
                        ledger::list_tasks(conn, status)
                            .unwrap_or_else(|e| json!({ "error": e.to_string() }))
                    }
                    "set" => {
                        let id = args.get("id").and_then(Value::as_str).unwrap_or("");
                        let title = args.get("title").and_then(Value::as_str).unwrap_or("");
                        let status = args.get("status").and_then(Value::as_str).unwrap_or("open");
                        let route = args.get("route").and_then(Value::as_str).unwrap_or("");
                        ledger::set_task(conn, id, title, status, route)
                            .unwrap_or_else(|e| json!({ "error": e.to_string() }))
                    }
                    _ => json!({ "error": format!("unknown ledger action: {action}") }),
                },
                Err(e) => json!({ "error": e.to_string() }),
            }
        }
        "sb_engine_db_stats" => match get_or_open_db(db_slot) {
            Ok(conn) => db::db_stats(conn),
            Err(e) => json!({ "error": e.to_string() }),
        },
        _ => json!({ "error": format!("unknown tool: {name}") }),
    };
    let mut result = json!({
        "content": [{ "type": "text", "text": data.to_string() }]
    });
    if name == "sb_engine_bandit_record" && data["ok"] == false {
        result["isError"] = json!(true);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_mcp_reuses_persistent_db_connection() {
        let conn = db::open_in_memory().expect("in-memory db");
        intel::index_file_symbols(&conn, "src/lib.rs", "pub fn cached_lookup() {}\n").unwrap();
        let mut slot = Some(conn);

        let r1 = handle_tool_call_with_db(
            &json!({ "name": "sb_engine_query", "arguments": { "symbol": "cached_lookup" } }),
            &mut slot,
        );
        let text1 = r1["content"][0]["text"].as_str().unwrap_or("");
        assert!(
            text1.contains("cached_lookup"),
            "expected symbol hit, got: {text1}"
        );

        let r2 = handle_tool_call_with_db(
            &json!({ "name": "sb_engine_db_stats", "arguments": {} }),
            &mut slot,
        );
        let text2 = r2["content"][0]["text"].as_str().unwrap_or("");
        assert!(
            text2.contains("\"symbols\":1"),
            "expected stats count 1, got: {text2}"
        );
        assert!(slot.is_some());
    }
}
