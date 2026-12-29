mod aep;
mod bandit;
mod bash_firewall;
mod catalog;
mod db;
mod guards;
mod intel;
mod ledger;
mod lifecycle;
mod loop_breaker;
mod mcp;
mod mcp_proxy;
mod policy;
mod router;
mod sarif_scan;
mod statusline;
mod telemetry;
mod v11_hotpath;

use serde::{Deserialize, Serialize};
use std::env;
use std::io::{self, Read};
use std::time::Instant;

#[derive(Debug, Deserialize)]
struct HookInput {
    #[serde(default)]
    event: String,
    #[serde(default)]
    tool_name: String,
    #[serde(default)]
    payload: serde_json::Value,
}

#[derive(Debug, Serialize)]
struct HookOutput {
    engine: &'static str,
    event: String,
    decision: &'static str,
    policy_source: &'static str,
    reason: String,
    elapsed_us: u128,
}

fn read_stdin_json() -> HookInput {
    let mut buf = String::new();
    let _ = io::stdin().read_to_string(&mut buf);
    if buf.trim().is_empty() {
        return HookInput {
            event: String::new(),
            tool_name: String::new(),
            payload: serde_json::Value::Null,
        };
    }
    serde_json::from_str(&buf).unwrap_or(HookInput {
        event: String::new(),
        tool_name: String::new(),
        payload: serde_json::Value::String(buf),
    })
}

fn main() {
    let start = Instant::now();
    let args: Vec<String> = env::args().collect();
    let cmd = args.get(1).map(|s| s.as_str()).unwrap_or("status");

    match cmd {
        "status" => {
            let status = serde_json::json!({
                "engine": "sb-engine",
                "version": env!("CARGO_PKG_VERSION"),
                "mode": "phase1.3-loop-bandit-mcp",
                "blood_wasm_loaded": policy::blood_wasm_available(),
                "fallback": "rust-deterministic",
                "telemetry": telemetry::summary(),
            });
            println!("{}", serde_json::to_string_pretty(&status).unwrap());
        }
        "hook" => {
            let event = args
                .get(2)
                .cloned()
                .unwrap_or_else(|| "PreToolUse".to_string());
            let provider = args.get(3).map(|s| s.as_str()).unwrap_or("antigravity");
            match event.as_str() {
                "SessionStart" => {
                    println!("{}", lifecycle::handle_session_start(provider));
                }
                "PostToolUse" => {
                    let input = read_stdin_json();
                    println!(
                        "{}",
                        lifecycle::handle_post_tool(provider, &input.tool_name, &input.payload)
                    );
                }
                "PreInvocation" => {
                    let burn_pct: u32 = args.get(4).and_then(|s| s.parse().ok()).unwrap_or(0);
                    println!("{}", lifecycle::handle_pre_invoke(provider, burn_pct));
                }
                "UserPromptSubmit" => {
                    let input = read_stdin_json();
                    println!("{}", lifecycle::handle_user_prompt(&input.payload));
                }
                "Stop" => {
                    println!("{}", lifecycle::handle_stop(provider));
                }
                _ => {
                    let mut input = read_stdin_json();
                    if input.event.is_empty() {
                        input.event = event;
                    }
                    let verdict =
                        guards::evaluate_all(&input.event, &input.tool_name, &input.payload);
                    let elapsed_us = start.elapsed().as_micros();
                    telemetry::record_event(
                        &input.event,
                        &input.tool_name,
                        verdict.decision,
                        verdict.source,
                        elapsed_us,
                    );
                    let out = HookOutput {
                        engine: "sb-engine",
                        event: input.event,
                        decision: verdict.decision,
                        policy_source: verdict.source,
                        reason: verdict.reason,
                        elapsed_us,
                    };
                    println!("{}", serde_json::to_string(&out).unwrap());
                }
            }
        }
        "loop" => {
            let sk = args.get(2).map(|s| s.as_str()).unwrap_or("default");
            let tn = args.get(3).map(|s| s.as_str()).unwrap_or("unknown");
            let failed = args.get(4).map(|s| s == "fail").unwrap_or(false);
            let max_r = args.get(5).and_then(|s| s.parse().ok()).unwrap_or(3);
            println!("{}", loop_breaker::check_and_update(sk, tn, failed, max_r));
        }
        "bandit" => {
            let sub = args.get(2).map(|s| s.as_str()).unwrap_or("rank");
            match sub {
                "record" => {
                    let route = args.get(3).map(|s| s.as_str()).unwrap_or("build");
                    let prov = args.get(4).map(|s| s.as_str()).unwrap_or("antigravity");
                    let reward = args.get(5).and_then(|s| s.parse().ok()).unwrap_or(1.0);
                    let lat = args.get(6).and_then(|s| s.parse().ok()).unwrap_or(0.0);
                    println!("{}", bandit::record_outcome(route, prov, reward, lat));
                }
                _ => {
                    let route = args.get(3).map(|s| s.as_str()).unwrap_or("build");
                    println!("{}", bandit::rank_route(route));
                }
            }
        }
        "db-stats" => match db::open_db() {
            Ok(conn) => println!("{}", db::db_stats(&conn)),
            Err(e) => {
                eprintln!("db-stats error: {e}");
                std::process::exit(1);
            }
        },
        "index" => {
            let Some(path) = args.get(2) else {
                eprintln!("Usage: sb-engine index <path>");
                std::process::exit(2);
            };
            let content = match std::fs::read_to_string(path) {
                Ok(c) => c,
                Err(e) => {
                    eprintln!("index read error ({path}): {e}");
                    std::process::exit(1);
                }
            };
            match db::open_db().and_then(|conn| intel::index_file_symbols(&conn, path, &content)) {
                Ok(count) => println!(
                    "{}",
                    serde_json::json!({ "ok": true, "path": path, "symbols_indexed": count })
                ),
                Err(e) => {
                    eprintln!("index error: {e}");
                    std::process::exit(1);
                }
            }
        }
        "query" => {
            let Some(symbol) = args.get(2) else {
                eprintln!("Usage: sb-engine query <symbol>");
                std::process::exit(2);
            };
            match db::open_db() {
                Ok(conn) => println!("{}", intel::query_symbol(&conn, symbol)),
                Err(e) => {
                    eprintln!("query error: {e}");
                    std::process::exit(1);
                }
            }
        }
        "blast" => {
            let Some(symbol) = args.get(2) else {
                eprintln!("Usage: sb-engine blast <symbol>");
                std::process::exit(2);
            };
            match db::open_db() {
                Ok(conn) => println!("{}", intel::blast_radius(&conn, symbol)),
                Err(e) => {
                    eprintln!("blast error: {e}");
                    std::process::exit(1);
                }
            }
        }
        "dedup" => {
            let Some(path) = args.get(2) else {
                eprintln!("Usage: sb-engine dedup <path> <turn>");
                std::process::exit(2);
            };
            let turn: i64 = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(1);
            let content = match std::fs::read_to_string(path) {
                Ok(c) => c,
                Err(e) => {
                    eprintln!("dedup read error ({path}): {e}");
                    std::process::exit(1);
                }
            };
            match db::open_db() {
                Ok(conn) => println!("{}", intel::check_read_dedup(&conn, path, &content, turn)),
                Err(e) => {
                    eprintln!("dedup error: {e}");
                    std::process::exit(1);
                }
            }
        }
        "route" => {
            let route = args.get(2).map(|s| s.as_str()).unwrap_or("build");
            let burn_pct: u32 = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(0);
            println!("{}", router::resolve_route(route, burn_pct));
        }
        "health" => {
            println!("{}", router::health_summary());
        }
        "ledger" => {
            let sub = args.get(2).map(|s| s.as_str()).unwrap_or("list");
            let conn = match db::open_db() {
                Ok(c) => c,
                Err(e) => {
                    eprintln!("ledger db error: {e}");
                    std::process::exit(1);
                }
            };
            match sub {
                "next" => match ledger::next_id(&conn) {
                    Ok(id) => println!("{}", serde_json::json!({ "next_id": id })),
                    Err(e) => {
                        eprintln!("ledger next error: {e}");
                        std::process::exit(1);
                    }
                },
                "list" => {
                    let status = args.get(3).map(|s| s.as_str());
                    match ledger::list_tasks(&conn, status) {
                        Ok(val) => println!("{val}"),
                        Err(e) => {
                            eprintln!("ledger list error: {e}");
                            std::process::exit(1);
                        }
                    }
                }
                "set" => {
                    let Some(id) = args.get(3) else {
                        eprintln!("Usage: sb-engine ledger set <id> <status> <route> <title...>");
                        std::process::exit(2);
                    };
                    let status = args.get(4).map(|s| s.as_str()).unwrap_or("open");
                    let route = args.get(5).map(|s| s.as_str()).unwrap_or("");
                    let title = if args.len() > 6 {
                        args[6..].join(" ")
                    } else {
                        String::new()
                    };
                    match ledger::set_task(&conn, id, &title, status, route) {
                        Ok(val) => println!("{val}"),
                        Err(e) => {
                            eprintln!("ledger set error: {e}");
                            std::process::exit(1);
                        }
                    }
                }
                _ => {
                    eprintln!("Usage: sb-engine ledger <next|list [status]|set <id> <status> <route> <title...>>");
                    std::process::exit(2);
                }
            }
        }
        "statusline" => println!("{}", statusline::render_statusline()),
        "catalog" => {
            let show_all = args.iter().any(|a| a == "--all");
            println!("{}", v11_hotpath::render_catalog_summary(show_all));
        }
        "run" => {
            let Some(tok) = args.get(2) else {
                eprintln!("Usage: sb-engine run <id|slug> [arg]");
                std::process::exit(2);
            };
            let arg = args.get(3).map(|s| s.as_str()).unwrap_or("");
            let res = v11_hotpath::run_engine(tok, arg);
            println!("{}", serde_json::to_string_pretty(&res).unwrap());
        }
        "aep-admit" => {
            let tool = args.get(2).map(|s| s.as_str()).unwrap_or("read_file");
            let target = args.get(3).map(|s| s.as_str());
            let mode = args.get(4).map(|s| s.as_str()).unwrap_or("enforce");
            let verdict = aep::admit_tool(tool, target, None, mode);
            println!("{}", aep::verdict_json(&verdict));
            if verdict.decision == aep::Decision::Deny {
                std::process::exit(1);
            }
        }
        "bash-guard" => {
            let cmd = args.get(2..).map(|s| s.join(" ")).unwrap_or_default();
            let verdict = bash_firewall::evaluate_command(&cmd);
            println!("{}", bash_firewall::verdict_to_json(&verdict));
            if verdict.decision == "deny" {
                std::process::exit(1);
            }
        }
        "scan" => {
            let target = args.get(2).map(|s| s.as_str()).unwrap_or(".");
            let sarif = args.iter().any(|a| a == "--sarif");
            let (count, findings) = sarif_scan::scan_path(std::path::Path::new(target));
            if sarif {
                println!("{}", sarif_scan::build_sarif_210(&findings));
            } else {
                println!(
                    "{}",
                    serde_json::json!({ "files_scanned": count, "findings": findings })
                );
            }
            if !findings.is_empty() {
                std::process::exit(1);
            }
        }
        "mcp" => {
            mcp::serve_stdio();
        }
        "mcp-proxy" => {
            let code = mcp_proxy::serve_proxy(&args[2..]);
            std::process::exit(code);
        }
        _ => {
            eprintln!("Usage: sb-engine <status|statusline|hook <event>|loop ...|bandit ...|db-stats|index <path>|query <sym>|blast <sym>|dedup <path> <turn>|route <route> [burn_pct]|health|ledger <next|list|set>|mcp>");
            std::process::exit(2);
        }
    }
}
