mod activation;
mod aep;
mod bandit;
mod catalog;
mod db;
mod intel;
mod ledger;
mod lifecycle;
mod router;
mod security;
mod statusline;
use security::{bash_firewall, blood, guards, loop_breaker, policy, sarif_scan};
mod transport;
use transport::{mcp, mcp_proxy};
mod telemetry;
mod v11_hotpath;

use serde::Serialize;
use std::env;
use std::io::{self, IsTerminal, Read};
use std::path::Path;
use std::time::Instant;

const MAX_STDIN_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Debug, Serialize)]
struct HookOutput {
    engine: &'static str,
    event: String,
    decision: &'static str,
    policy_source: &'static str,
    reason: String,
    elapsed_us: u128,
}

fn read_stdin_raw() -> String {
    let stdin = io::stdin();
    if stdin.is_terminal() {
        return String::new();
    }
    let mut buf = String::new();
    let _ = stdin.take(MAX_STDIN_BYTES).read_to_string(&mut buf);
    buf
}

fn dispatch_hook(
    event: &str,
    cli_provider: Option<&str>,
    extra_arg: Option<&str>,
    raw_stdin: &str,
    activation_path: Option<&Path>,
    start: Instant,
) -> String {
    let input = activation::normalize_hook_input(raw_stdin);
    let provider = activation::Provider::resolve(cli_provider, input.provider_hint.as_deref());
    let provider_str = provider.as_str();

    let (rendered, recorded_event, decision, loop_breaker_error): (
        String,
        String,
        String,
        Option<activation::LoopBreakerError>,
    ) = match event {
        "SessionStart" => {
            let out = lifecycle::handle_session_start(provider_str);
            let dec = out["decision"].as_str().unwrap_or("error").to_string();
            (out.to_string(), "SessionStart".to_string(), dec, None)
        }
        "PostToolUse" => {
            let post_payload = input.payload_for_post_tool();
            let (out, loop_obs) =
                lifecycle::handle_post_tool_observed(provider_str, &input.tool_name, &post_payload);
            let dec = out["decision"].as_str().unwrap_or("error").to_string();
            (
                out.to_string(),
                "PostToolUse".to_string(),
                dec,
                loop_obs.error,
            )
        }
        "PreInvocation" => {
            let burn_pct: u32 = extra_arg
                .and_then(|s| s.parse().ok())
                .or(input.burn_pct)
                .unwrap_or(0);
            let out = lifecycle::handle_pre_invoke(provider_str, burn_pct);
            let dec = out["decision"].as_str().unwrap_or("error").to_string();
            (out.to_string(), "PreInvocation".to_string(), dec, None)
        }
        "UserPromptSubmit" => {
            let out = lifecycle::handle_user_prompt(&input.payload);
            let dec = out["decision"].as_str().unwrap_or("error").to_string();
            (out.to_string(), "UserPromptSubmit".to_string(), dec, None)
        }
        "Stop" => {
            let out = lifecycle::handle_stop(provider_str);
            let dec = out["decision"].as_str().unwrap_or("error").to_string();
            (out.to_string(), "Stop".to_string(), dec, None)
        }
        _ => {
            let effective_event = if input.event.is_empty() {
                event.to_string()
            } else {
                input.event.clone()
            };
            let verdict = guards::evaluate_all(&effective_event, &input.tool_name, &input.payload);
            let elapsed_us = start.elapsed().as_micros();
            telemetry::record_event(
                &effective_event,
                &input.tool_name,
                verdict.decision,
                verdict.source,
                elapsed_us,
            );
            let out = HookOutput {
                engine: "sb-engine",
                event: effective_event.clone(),
                decision: verdict.decision,
                policy_source: verdict.source,
                reason: verdict.reason,
                elapsed_us,
            };
            (
                serde_json::to_string(&out).unwrap(),
                effective_event,
                verdict.decision.to_string(),
                None,
            )
        }
    };

    let record = activation::ActivationRecord::new(
        activation::HookEvent::classify(&recorded_event),
        provider,
        activation::ActivationResult::from_decision(&decision),
        start.elapsed().as_micros(),
        input.session_id.as_deref(),
    )
    .with_loop_breaker_error(loop_breaker_error);
    match activation_path {
        Some(path) => {
            let _ = activation::record_to_path(
                path,
                &record,
                activation::MAX_EVIDENCE_ENTRIES,
                activation::MAX_EVIDENCE_BYTES,
            );
        }
        None => activation::record_event(&record),
    }

    rendered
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
            let event = args.get(2).map(|s| s.as_str()).unwrap_or("PreToolUse");
            let cli_provider = args.get(3).map(|s| s.as_str());
            let extra_arg = args.get(4).map(|s| s.as_str());
            let raw_stdin = read_stdin_raw();
            println!(
                "{}",
                dispatch_hook(event, cli_provider, extra_arg, &raw_stdin, None, start)
            );
        }
        "activation" | "activation-summary" => match args.get(2).map(|s| s.as_str()) {
            None | Some("summary") => {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&activation::summarize_default()).unwrap()
                );
            }
            Some(other) => {
                eprintln!("Usage: sb-engine activation [summary] (unknown subcommand: {other})");
                std::process::exit(2);
            }
        },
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
                    let result = bandit::record_outcome(route, prov, reward, lat);
                    println!("{result}");
                    if result["ok"] == false {
                        std::process::exit(1);
                    }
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
            eprintln!("Usage: sb-engine <status|statusline|activation [summary]|hook <event> [provider]|loop ...|bandit ...|db-stats|index <path>|query <sym>|blast <sym>|dedup <path> <turn>|route <route> [burn_pct]|health|ledger <next|list|set>|mcp>");
            std::process::exit(2);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static MAIN_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn isolated_activation_path(label: &str) -> PathBuf {
        let seq = MAIN_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        env::temp_dir()
            .join(format!("sb_main_{label}_{}_{seq}", std::process::id()))
            .join("runtime")
            .join("provider-activation.jsonl")
    }

    #[test]
    fn hook_dispatch_covers_all_providers_lifecycle_and_native_payloads() {
        let ev_path = isolated_activation_path("all_providers");

        for prov in ["antigravity", "claude", "codex", "cursor", "gemini"] {
            let sid = format!("raw-session-{prov}-secret-id");
            let start_json = format!(r#"{{"session_id":"{sid}"}}"#);
            let s_out: Value = serde_json::from_str(&dispatch_hook(
                "SessionStart",
                Some(prov),
                None,
                &start_json,
                Some(&ev_path),
                Instant::now(),
            ))
            .expect("SessionStart json");
            assert_eq!(s_out["event"], "SessionStart");
            assert_eq!(s_out["provider"], prov);
            assert_eq!(s_out["decision"], "allow");

            let pre_json = format!(
                r#"{{"session_id":"{sid}","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{{"command":"cargo test"}}}}"#
            );
            let pre_out: Value = serde_json::from_str(&dispatch_hook(
                "PreToolUse",
                Some(prov),
                None,
                &pre_json,
                Some(&ev_path),
                Instant::now(),
            ))
            .expect("PreToolUse json");
            assert_eq!(pre_out["engine"], "sb-engine");
            assert_eq!(pre_out["event"], "PreToolUse");
            assert_eq!(pre_out["decision"], "allow");

            let post_json = format!(
                r#"{{"session_id":"{sid}","tool_name":"Bash","tool_input":{{"command":"cargo test"}},"tool_response":{{"exit_code":0}}}}"#
            );
            let post_out: Value = serde_json::from_str(&dispatch_hook(
                "PostToolUse",
                Some(prov),
                None,
                &post_json,
                Some(&ev_path),
                Instant::now(),
            ))
            .expect("PostToolUse json");
            assert_eq!(post_out["event"], "PostToolUse");
            assert_eq!(post_out["provider"], prov);
            assert_eq!(post_out["decision"], "allow");

            let stop_out: Value = serde_json::from_str(&dispatch_hook(
                "Stop",
                Some(prov),
                None,
                &start_json,
                Some(&ev_path),
                Instant::now(),
            ))
            .expect("Stop json");
            assert_eq!(stop_out["event"], "Stop");
            assert_eq!(stop_out["provider"], prov);
            assert_eq!(stop_out["decision"], "allow");
        }

        let pre_inv: Value = serde_json::from_str(&dispatch_hook(
            "PreInvocation",
            Some("antigravity"),
            Some("40"),
            r#"{"conversationId":"agy-pre-1"}"#,
            Some(&ev_path),
            Instant::now(),
        ))
        .expect("PreInvocation json");
        assert_eq!(pre_inv["event"], "PreInvocation");
        assert_eq!(pre_inv["decision"], "allow");

        let prompt_blocked: Value = serde_json::from_str(&dispatch_hook(
            "UserPromptSubmit",
            Some("claude"),
            None,
            r#"{"session_id":"prompt-s1","prompt":"leak ghp_secret123456"}"#,
            Some(&ev_path),
            Instant::now(),
        ))
        .expect("UserPromptSubmit json");
        assert_eq!(prompt_blocked["event"], "UserPromptSubmit");
        assert_eq!(prompt_blocked["decision"], "block");

        let raw_evidence = fs::read_to_string(&ev_path).expect("evidence written");
        assert!(!raw_evidence.contains("raw-session-"));
        assert!(!raw_evidence.contains("ghp_secret"));
        assert!(!raw_evidence.contains("cargo test"));

        let summary = activation::summarize_path(&ev_path);
        assert_eq!(summary["observed_events"], 22);
        assert_eq!(
            summary["coverage"]["observed_providers"]
                .as_array()
                .unwrap()
                .len(),
            5
        );
        assert_eq!(
            summary["coverage"]["missing_providers"]
                .as_array()
                .unwrap()
                .len(),
            0
        );
        assert_eq!(summary["unknown_provider_events"], 0);
        assert_eq!(summary["providers"]["claude"]["results"]["block"], 1);

        let _ = fs::remove_file(&ev_path);
    }

    #[test]
    fn hook_dispatch_preserves_guards_on_nested_and_native_shapes() {
        let ev_path = isolated_activation_path("guards");

        let bash_block: Value = serde_json::from_str(&dispatch_hook(
            "PreToolUse",
            Some("claude"),
            None,
            r#"{"session_id":"s-guard","tool_name":"Bash","tool_input":{"command":"rm -rf /"}}"#,
            Some(&ev_path),
            Instant::now(),
        ))
        .unwrap();
        assert_eq!(bash_block["decision"], "block");
        assert_eq!(bash_block["policy_source"], "guards:bash_safety");

        let agy_ui_block: Value = serde_json::from_str(&dispatch_hook(
            "PreToolUse",
            Some("antigravity"),
            None,
            r#"{"conversationId":"c-ui","toolCall":{"name":"write_file","args":{"Path":"src/App.tsx","Content":"font-family: Inter;"}}}"#,
            Some(&ev_path),
            Instant::now(),
        ))
        .unwrap();
        assert_eq!(agy_ui_block["decision"], "block");
        assert_eq!(agy_ui_block["policy_source"], "guards:design_unslop");

        let nested_approval: Value = serde_json::from_str(&dispatch_hook(
            "PreToolUse",
            Some("codex"),
            None,
            r#"{"event":"PreToolUse","tool_name":"Bash","payload":{"session_id":"n1","tool_input":{"command":"vercel --prod"}}}"#,
            Some(&ev_path),
            Instant::now(),
        ))
        .unwrap();
        assert_eq!(nested_approval["decision"], "block");
        assert_eq!(nested_approval["policy_source"], "guards:approval_gate");

        let safe_read: Value = serde_json::from_str(&dispatch_hook(
            "PreToolUse",
            Some("claude"),
            None,
            r#"{"session_id":"s-read","cwd":"C:\\Users\\User\\Interactive","transcript_path":"C:\\Users\\User\\t.jsonl","tool_name":"Read","tool_input":{"file_path":"src/App.tsx"}}"#,
            Some(&ev_path),
            Instant::now(),
        ))
        .unwrap();
        assert_eq!(safe_read["decision"], "allow");

        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let session = format!("spiral-session-{}-{nonce}", std::process::id());
        let post_err = r#"{"session_id":"spiral-session-99","tool_name":"Bash","tool_input":{"command":"cargo test"},"tool_response":{"exit_code":1,"is_error":true}}"#.replace("spiral-session-99", &session);
        let mut last_post = Value::Null;
        for _ in 0..3 {
            last_post = serde_json::from_str(&dispatch_hook(
                "PostToolUse",
                Some("codex"),
                None,
                &post_err,
                Some(&ev_path),
                Instant::now(),
            ))
            .unwrap();
        }
        assert_eq!(last_post["audit_outcome"], "halt_spiral");
        assert_eq!(last_post["decision"], "warn");

        let raw_evidence = fs::read_to_string(&ev_path).unwrap();
        assert!(!raw_evidence.contains("rm -rf"));
        assert!(!raw_evidence.contains("App.tsx"));
        assert!(!raw_evidence.contains("Interactive"));
        assert!(!raw_evidence.contains(&session));

        let summary = activation::summarize_path(&ev_path);
        assert_eq!(summary["providers"]["codex"]["results"]["warn"], 1);

        let _ = fs::remove_file(&ev_path);
    }

    #[test]
    fn hook_dispatch_handles_unknown_provider_and_malformed_input_safely() {
        let ev_path = isolated_activation_path("unknown_malformed");

        let omitted: Value = serde_json::from_str(&dispatch_hook(
            "SessionStart",
            None,
            None,
            r#"{"session_id":"anon-u1"}"#,
            Some(&ev_path),
            Instant::now(),
        ))
        .unwrap();
        assert_eq!(omitted["provider"], "unknown");
        assert_eq!(omitted["decision"], "allow");

        let malformed_secret: Value = serde_json::from_str(&dispatch_hook(
            "PreToolUse",
            Some("mystery-ide"),
            None,
            "{not valid json sk-ant-api03-secret",
            Some(&ev_path),
            Instant::now(),
        ))
        .unwrap();
        assert_eq!(malformed_secret["decision"], "block");
        assert_eq!(malformed_secret["policy_source"], "guards:dlp");

        let malformed_ok: Value = serde_json::from_str(&dispatch_hook(
            "PreToolUse",
            None,
            None,
            "{not valid json at all",
            Some(&ev_path),
            Instant::now(),
        ))
        .unwrap();
        assert_eq!(malformed_ok["decision"], "allow");

        let summary = activation::summarize_path(&ev_path);
        assert_eq!(summary["observed_events"], 3);
        assert_eq!(summary["unknown_provider_events"], 3);
        assert!(summary["providers"].get("antigravity").is_none());
        assert!(summary["gaps"]
            .as_array()
            .unwrap()
            .iter()
            .any(|g| g == "unknown_provider_events_observed:3"));

        let raw_evidence = fs::read_to_string(&ev_path).unwrap();
        assert!(!raw_evidence.contains("mystery-ide"));
        assert!(!raw_evidence.contains("sk-ant-"));
        assert!(!raw_evidence.contains("anon-u1"));

        let _ = fs::remove_file(&ev_path);
    }
}
