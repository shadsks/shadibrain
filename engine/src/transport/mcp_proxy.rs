//! Scale-to-Zero Lazy MCP Stdio Proxy (`sb-engine mcp-proxy <name> --idle-sec <N> -- <cmd> [args...]`).
//! - Answers `initialize` and cached `tools/list` in <1ms using ~2 MB RAM (0 Python child spawned).
//! - Auto-wakes the real child process on first `tools/call` (or cache-miss `tools/list`).
//! - Auto-sleeps (kills) the heavy child after `idle_sec` of inactivity while keeping the MCP pipe alive.
//! - Reaps child cleanly on stdin EOF (zero orphan processes).

use serde_json::{json, Value};
use std::fs;
use std::io::{self, BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

struct ChildState {
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    stdout: Option<BufReader<ChildStdout>>,
    last_activity: Instant,
    init_req: Option<Value>,
}

fn cache_path(name: &str) -> PathBuf {
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_else(|_| ".".to_string());
    let dir = PathBuf::from(home)
        .join(".claude")
        .join("superbrain")
        .join("runtime")
        .join("mcp-proxy-cache");
    let _ = fs::create_dir_all(&dir);
    let safe: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    dir.join(format!("{safe}.json"))
}

fn load_cached_tools(name: &str) -> Option<Value> {
    let raw = fs::read_to_string(cache_path(name)).ok()?;
    serde_json::from_str(&raw).ok()
}

fn save_cached_tools(name: &str, result: &Value) {
    let p = cache_path(name);
    let tmp = p.with_extension("json.tmp");
    if let Ok(s) = serde_json::to_string(result) {
        if fs::write(&tmp, s).is_ok() {
            let _ = fs::rename(&tmp, &p);
        }
    }
}

fn kill_child(st: &mut ChildState) {
    st.stdin = None;
    st.stdout = None;
    if let Some(mut ch) = st.child.take() {
        let _ = ch.kill();
        let _ = ch.wait();
    }
}

fn send_and_read_response(
    stdin: &mut ChildStdin,
    stdout: &mut BufReader<ChildStdout>,
    req: &Value,
    expected_id: Option<&Value>,
) -> io::Result<Option<Value>> {
    let line = serde_json::to_string(req).map_err(io::Error::other)?;
    stdin.write_all(line.as_bytes())?;
    stdin.write_all(b"\n")?;
    stdin.flush()?;
    if expected_id.is_none() {
        return Ok(None);
    }
    let mut buf = String::new();
    for _ in 0..64 {
        buf.clear();
        let n = stdout.read_line(&mut buf)?;
        if n == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "child closed stdout",
            ));
        }
        let trimmed = buf.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
            if val.get("id").is_some() {
                return Ok(Some(val));
            }
        }
    }
    Err(io::Error::new(
        io::ErrorKind::TimedOut,
        "no matching JSON-RPC response from child",
    ))
}

fn ensure_child_running(st: &mut ChildState, cmd: &str, args: &[String]) -> io::Result<()> {
    if let Some(ref mut ch) = st.child {
        if matches!(ch.try_wait(), Ok(None)) {
            return Ok(());
        }
        kill_child(st);
    }
    let mut ch = Command::new(cmd)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let mut c_in = ch
        .stdin
        .take()
        .ok_or_else(|| io::Error::other("child stdin unavailable"))?;
    let c_out = ch
        .stdout
        .take()
        .ok_or_else(|| io::Error::other("child stdout unavailable"))?;
    let mut reader = BufReader::new(c_out);

    let init_msg = st.init_req.clone().unwrap_or_else(|| {
        json!({
            "jsonrpc": "2.0",
            "id": 0,
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": { "name": "sb-engine-proxy", "version": env!("CARGO_PKG_VERSION") }
            }
        })
    });
    let init_id = init_msg.get("id").cloned().unwrap_or_else(|| json!(0));
    let _ = send_and_read_response(&mut c_in, &mut reader, &init_msg, Some(&init_id))?;
    let notif = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
    let _ = send_and_read_response(&mut c_in, &mut reader, &notif, None)?;

    st.child = Some(ch);
    st.stdin = Some(c_in);
    st.stdout = Some(reader);
    st.last_activity = Instant::now();
    Ok(())
}

pub fn serve_proxy(args: &[String]) -> i32 {
    let mut name = String::from("mcp");
    let mut idle_sec: u64 = 180;
    let mut sep_idx: Option<usize> = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--" => {
                sep_idx = Some(i);
                break;
            }
            "--idle-sec" if i + 1 < args.len() => {
                idle_sec = args[i + 1].parse().unwrap_or(180);
                i += 2;
            }
            other if i == 0 && !other.starts_with("--") => {
                name = other.to_string();
                i += 1;
            }
            _ => i += 1,
        }
    }
    let Some(idx) = sep_idx else {
        eprintln!("Usage: sb-engine mcp-proxy <name> [--idle-sec N] -- <cmd> [args...]");
        return 2;
    };
    if idx + 1 >= args.len() {
        eprintln!("Missing target command after `--`");
        return 2;
    }
    let target_cmd = args[idx + 1].clone();
    let target_args: Vec<String> = args[idx + 2..].to_vec();

    let state = Arc::new(Mutex::new(ChildState {
        child: None,
        stdin: None,
        stdout: None,
        last_activity: Instant::now(),
        init_req: None,
    }));

    // Background idle-sleep reaper thread
    let reaper_state = Arc::clone(&state);
    thread::spawn(move || loop {
        thread::sleep(Duration::from_secs(15));
        if let Ok(mut st) = reaper_state.lock() {
            if st.child.is_some() && st.last_activity.elapsed() >= Duration::from_secs(idle_sec) {
                kill_child(&mut st);
            }
        }
    });

    let stdin = io::stdin();
    let mut stdout = io::stdout();
    for line_res in stdin.lock().lines() {
        let Ok(line) = line_res else {
            break;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(req) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let method = req.get("method").and_then(|m| m.as_str()).unwrap_or("");
        let id = req.get("id").cloned();

        // 1. Fast zero-child `initialize` & `ping`
        if method == "initialize" {
            if let Ok(mut st) = state.lock() {
                st.init_req = Some(req.clone());
            }
            let proto = req
                .pointer("/params/protocolVersion")
                .and_then(|v| v.as_str())
                .unwrap_or("2024-11-05");
            if let Some(req_id) = id {
                let resp = json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "protocolVersion": proto,
                        "capabilities": { "tools": {} },
                        "serverInfo": {
                            "name": format!("sb-proxy:{name}"),
                            "version": env!("CARGO_PKG_VERSION")
                        }
                    }
                });
                let _ = writeln!(stdout, "{resp}");
                let _ = stdout.flush();
            }
            continue;
        }
        if method == "notifications/initialized" || id.is_none() {
            continue;
        }
        if method == "ping" {
            if let Some(req_id) = id {
                let resp = json!({ "jsonrpc": "2.0", "id": req_id, "result": {} });
                let _ = writeln!(stdout, "{resp}");
                let _ = stdout.flush();
            }
            continue;
        }

        // 2. Fast zero-child `tools/list` from disk cache
        if method == "tools/list" {
            if let Some(cached) = load_cached_tools(&name) {
                if let Some(req_id) = id {
                    let resp = json!({ "jsonrpc": "2.0", "id": req_id, "result": cached });
                    let _ = writeln!(stdout, "{resp}");
                    let _ = stdout.flush();
                }
                continue;
            }
        }

        // 3. Auto-wake real child for `tools/call` or uncached `tools/list`
        let resp_val = if let Ok(mut st) = state.lock() {
            match ensure_child_running(&mut st, &target_cmd, &target_args) {
                Ok(()) => {
                    st.last_activity = Instant::now();
                    let inner = &mut *st;
                    match (inner.stdin.as_mut(), inner.stdout.as_mut()) {
                        (Some(cin), Some(cout)) => {
                            match send_and_read_response(cin, cout, &req, id.as_ref()) {
                                Ok(Some(mut v)) => {
                                    if method == "tools/list" {
                                        if let Some(res) = v.get("result") {
                                            save_cached_tools(&name, res);
                                        }
                                    }
                                    if let Some(req_id) = id.as_ref() {
                                        if let Some(obj) = v.as_object_mut() {
                                            obj.insert("id".to_string(), req_id.clone());
                                        }
                                    }
                                    v
                                }
                                Ok(None) => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
                                Err(e) => {
                                    kill_child(&mut st);
                                    json!({
                                        "jsonrpc": "2.0",
                                        "id": id,
                                        "error": { "code": -32000, "message": format!("mcp-proxy child error: {e}") }
                                    })
                                }
                            }
                        }
                        _ => json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "error": { "code": -32000, "message": "mcp-proxy child pipe unavailable" }
                        }),
                    }
                }
                Err(e) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32000, "message": format!("mcp-proxy spawn error: {e}") }
                }),
            }
        } else {
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32000, "message": "mcp-proxy lock poisoned" }
            })
        };
        let _ = writeln!(stdout, "{resp_val}");
        let _ = stdout.flush();
    }

    if let Ok(mut st) = state.lock() {
        kill_child(&mut st);
    }
    0
}
