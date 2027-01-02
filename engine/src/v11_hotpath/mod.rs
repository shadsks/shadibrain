//! Native Rust v11 hot-path engines & BloodBag CLI fusion inside sb-engine.

mod demand;
mod gotcha;
mod pipelines;
mod recovery;
#[cfg(test)]
mod recovery_tests;

use crate::catalog::{find_engine, EngineSpec, CATALOG, TOTAL_ENGINES};
use serde_json::{json, Value};
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// Operational classification for a catalog engine entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum DispatchKind {
    /// Implemented natively in Rust inside `v11_hotpath::run_engine`.
    RustNative,
    /// Implemented via Blood `bgrep` subprocess inside `v11_hotpath::run_engine`.
    RustBloodSearch,
    /// Implemented in another module/subcommand of this crate, not `v11_hotpath::run_engine`.
    OtherEngineModule,
    /// Fusion entry (`721..=770`) with no executable implementation in `v11_hotpath`.
    FusionUnavailable,
    /// Catalog metadata entry with no verified executable implementation.
    CatalogOnly,
}

impl DispatchKind {
    /// Returns the stable machine-readable snake_case tag for this dispatch kind.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::RustNative => "rust_native",
            Self::RustBloodSearch => "rust_blood_search",
            Self::OtherEngineModule => "other_engine_module",
            Self::FusionUnavailable => "fusion_unavailable",
            Self::CatalogOnly => "catalog_only",
        }
    }
}

/// Per-ID operational metadata describing implementation, trigger, inputs, and test evidence.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub struct EngineOperationalMeta {
    pub kind: DispatchKind,
    pub executable_in_dispatcher: bool,
    pub implementation: &'static str,
    pub trigger: &'static str,
    pub inputs: &'static str,
    pub test_evidence: &'static str,
}

impl EngineOperationalMeta {
    /// Serializes operational metadata to JSON.
    #[must_use]
    pub fn to_json(self) -> Value {
        json!({
            "kind": self.kind.as_str(),
            "executable_in_dispatcher": self.executable_in_dispatcher,
            "implementation": self.implementation,
            "trigger": self.trigger,
            "inputs": self.inputs,
            "test_evidence": self.test_evidence
        })
    }
}

/// Returns verified operational metadata for a catalog engine ID, or `"unknown"` fields when unverified.
#[must_use]
pub fn engine_operational_meta(id: u16) -> EngineOperationalMeta {
    match id {
        187 => EngineOperationalMeta {
            kind: DispatchKind::RustNative,
            executable_in_dispatcher: true,
            implementation: "rust-native: v11_hotpath::run_engine (U+2014 em-dash check)",
            trigger: "cli: sb-engine run 187 <text>",
            inputs: "text: &str",
            test_evidence: "unit: v11_hotpath::tests::native_hotpaths_preserve_behavior_and_keys",
        },
        275 => EngineOperationalMeta {
            kind: DispatchKind::RustNative,
            executable_in_dispatcher: true,
            implementation: "rust-native: v11_hotpath::is_ephemeral_path",
            trigger: "cli: sb-engine run 275 <path>",
            inputs: "path: &str",
            test_evidence: "unit: v11_hotpath::tests::native_hotpaths_preserve_behavior_and_keys",
        },
        276 => EngineOperationalMeta {
            kind: DispatchKind::RustNative,
            executable_in_dispatcher: true,
            implementation: "rust-native: v11_hotpath::is_real_verification_cmd",
            trigger: "cli: sb-engine run 276 <cmd>",
            inputs: "cmd: &str",
            test_evidence: "unit: v11_hotpath::tests::native_hotpaths_preserve_behavior_and_keys",
        },
        372 => EngineOperationalMeta {
            kind: DispatchKind::RustNative,
            executable_in_dispatcher: true,
            implementation: "rust-native: v11_hotpath::check_ps5_pitfalls",
            trigger: "cli: sb-engine run 372 <cmd>",
            inputs: "cmd: &str",
            test_evidence: "unit: v11_hotpath::tests::native_hotpaths_preserve_behavior_and_keys",
        },
        381 => EngineOperationalMeta {
            kind: DispatchKind::RustNative,
            executable_in_dispatcher: true,
            implementation: "rust-native: v11_hotpath::check_watch_mode",
            trigger: "cli: sb-engine run 381 <cmd>",
            inputs: "cmd: &str",
            test_evidence: "unit: v11_hotpath::tests::native_hotpaths_preserve_behavior_and_keys",
        },
        472 => EngineOperationalMeta {
            kind: DispatchKind::RustNative,
            executable_in_dispatcher: true,
            implementation: "rust-native: v11_hotpath::check_test_relaxation",
            trigger: "cli: sb-engine run 472 <diff>",
            inputs: "diff: &str",
            test_evidence: "unit: v11_hotpath::tests::native_hotpaths_preserve_behavior_and_keys",
        },
        6 => EngineOperationalMeta {
            kind: DispatchKind::RustBloodSearch,
            executable_in_dispatcher: true,
            implementation: "rust+blood: v11_hotpath::blood_search (bgrep); also src/intel.rs::index_file_symbols|query_symbol",
            trigger: "cli: sb-engine run 6 <query> | sb-engine index <path> | sb-engine query <symbol>",
            inputs: "query: non-empty &str (cwd=.)",
            test_evidence: "unit: v11_hotpath::tests::search_engines_require_input_and_preserve_dispatch; intel::tests::test_index_query_and_blast_radius",
        },
        280 => EngineOperationalMeta {
            kind: DispatchKind::RustBloodSearch,
            executable_in_dispatcher: true,
            implementation: "rust+blood: v11_hotpath::blood_search (bgrep)",
            trigger: "cli: sb-engine run 280 <query>",
            inputs: "query: non-empty &str (cwd=.)",
            test_evidence: "unit: v11_hotpath::tests::search_engines_require_input_and_preserve_dispatch",
        },
        368 => EngineOperationalMeta {
            kind: DispatchKind::RustBloodSearch,
            executable_in_dispatcher: true,
            implementation: "rust+blood: v11_hotpath::blood_search (bgrep)",
            trigger: "cli: sb-engine run 368 <query>",
            inputs: "query: non-empty &str (cwd=.)",
            test_evidence: "unit: v11_hotpath::tests::search_engines_require_input_and_preserve_dispatch",
        },
        5 => EngineOperationalMeta {
            kind: DispatchKind::OtherEngineModule,
            executable_in_dispatcher: false,
            implementation: "rust-module: src/loop_breaker.rs::check_and_update",
            trigger: "cli: sb-engine loop <session_key> <tool_name> [fail] [max_retries] | mcp: sb_engine_loop_check",
            inputs: "session_key: &str, tool_name: &str, failed: bool, max_retries: i64",
            test_evidence: "unknown",
        },
        8 => EngineOperationalMeta {
            kind: DispatchKind::OtherEngineModule,
            executable_in_dispatcher: false,
            implementation: "rust-module: src/telemetry.rs::record_event|summary",
            trigger: "cli: sb-engine status | sb-engine hook <event> | mcp: sb_engine_telemetry",
            inputs: "event: &str, tool_name: &str, decision: &str, policy_source: &str, elapsed_us: u128",
            test_evidence: "unknown",
        },
        9 => EngineOperationalMeta {
            kind: DispatchKind::OtherEngineModule,
            executable_in_dispatcher: false,
            implementation: "rust-module: src/intel.rs::blast_radius",
            trigger: "cli: sb-engine blast <symbol> | mcp: sb_engine_blast",
            inputs: "symbol: &str",
            test_evidence: "unit: intel::tests::test_index_query_and_blast_radius",
        },
        10 => EngineOperationalMeta {
            kind: DispatchKind::OtherEngineModule,
            executable_in_dispatcher: false,
            implementation: "rust-module(partial): src/guards.rs::evaluate_all (design anti-slop gate)",
            trigger: "cli: sb-engine hook <event> | mcp: sb_engine_guard",
            inputs: "event: &str, tool_name: &str, payload: serde_json::Value",
            test_evidence: "unit: guards::tests",
        },
        12 => EngineOperationalMeta {
            kind: DispatchKind::OtherEngineModule,
            executable_in_dispatcher: false,
            implementation: "rust-module: src/bandit.rs::record_outcome|rank_route + src/router.rs::resolve_route",
            trigger: "cli: sb-engine bandit|route | mcp: sb_engine_bandit_record|sb_engine_bandit_rank|sb_engine_route",
            inputs: "route: &str, provider/burn_pct",
            test_evidence: "unit: router::tests (bandit.rs: unknown)",
        },
        35 => EngineOperationalMeta {
            kind: DispatchKind::OtherEngineModule,
            executable_in_dispatcher: false,
            implementation: "rust-module: src/intel.rs::check_read_dedup",
            trigger: "cli: sb-engine dedup <path> <turn>",
            inputs: "path: &str, turn: i64",
            test_evidence: "unit: intel::tests::test_read_dedup",
        },
        679 => EngineOperationalMeta {
            kind: DispatchKind::RustNative,
            executable_in_dispatcher: true,
            implementation: "rust-native: v11_hotpath::gotcha (offline drafts)",
            trigger: "cli: run 679 <input>",
            inputs: "JSON episodes or records, plain ASCII words only",
            test_evidence: "unit: v11_hotpath::recovery_tests::gotcha_dispatch",
        },
        146 | 485 => EngineOperationalMeta {
            kind: DispatchKind::RustNative,
            executable_in_dispatcher: true,
            implementation: "rust-native: v11_hotpath::demand (offline evidence)",
            trigger: "cli: sb-engine run <id|slug> <input>",
            inputs: if id == 146 { "failure text or JSON activity" } else { "JSON runs and optional items" },
            test_evidence: "unit: v11_hotpath::demand::evidence",
        },
        44 | 191 | 471 | 483 | 484 | 721 => EngineOperationalMeta {
            kind: DispatchKind::RustNative,
            executable_in_dispatcher: true,
            implementation: "rust-native: v11_hotpath::recovery (local snapshot checks)",
            trigger: "cli: sb-engine run <id|slug> <input>",
            inputs: if id == 44 { "payload text" } else { "JSON evidence snapshot" },
            test_evidence: "unit: v11_hotpath::recovery_tests",
        },
        722..=770 => EngineOperationalMeta {
            kind: DispatchKind::FusionUnavailable,
            executable_in_dispatcher: false,
            implementation: "unknown",
            trigger: "unknown",
            inputs: "unknown",
            test_evidence: "unknown",
        },
        _ => EngineOperationalMeta {
            kind: DispatchKind::CatalogOnly,
            executable_in_dispatcher: false,
            implementation: "unknown",
            trigger: "unknown",
            inputs: "unknown",
            test_evidence: "unknown",
        },
    }
}

/// Returns true when `path` points to a scratch or temporary location.
#[must_use]
pub fn is_ephemeral_path(path: &str) -> bool {
    let low = path.replace('\\', "/").to_ascii_lowercase();
    low.contains("/scratch/")
        || low.contains("/.t3/scratch/")
        || low.contains("/tmp/")
        || low.contains("/temp/")
        || low.ends_with(".scratch.py")
        || low.ends_with(".tmp.py")
}

/// Classifies whether `cmd` is a real verification command and returns its category.
#[must_use]
pub fn is_real_verification_cmd(cmd: &str) -> (bool, &'static str) {
    let low = cmd.trim().to_ascii_lowercase();
    if low.is_empty() {
        return (false, "empty");
    }
    for n in [
        "start-sleep",
        "sleep ",
        "ls ",
        "dir ",
        "get-childitem",
        "cd ",
        "pwd",
        "echo ",
        "cat ",
        "test-path",
    ] {
        if low.starts_with(n) {
            return (false, "noise");
        }
    }
    for (needle, cat) in [
        ("pytest", "pytest"),
        ("npm test", "npm_test"),
        ("vitest", "vitest"),
        ("jest", "jest"),
        ("node --test", "node_test"),
        ("cargo test", "cargo_test"),
        ("go test", "go_test"),
        ("tsc", "tsc"),
        ("ruff", "ruff"),
        ("eslint", "eslint"),
        ("npm run build", "build"),
        ("sb-engine", "superbrain"),
    ] {
        if low.contains(needle) {
            return (true, cat);
        }
    }
    (false, "other")
}

/// Detects interactive watch-mode invocations of vitest or jest.
#[must_use]
pub fn check_watch_mode(cmd: &str) -> Option<&'static str> {
    let low = cmd.to_ascii_lowercase();
    if low.contains("vitest") && !low.contains(" run") && !low.contains("--run") {
        return Some("[WatchKiller #381] Pass `vitest run` so vitest does not hang in watch mode.");
    }
    if low.contains("jest")
        && !low.contains("--watchall=false")
        && !low.contains("ci=1")
        && !low.contains("--ci")
    {
        return Some(
            "[WatchKiller #381] Pass `--watchAll=false` or `CI=1` for non-interactive jest.",
        );
    }
    None
}

/// Detects unquoted `&&` or `||` operators rejected by Windows PowerShell 5.1.
#[must_use]
pub fn check_ps5_pitfalls(cmd: &str) -> Option<&'static str> {
    let (mut in_s, mut in_d) = (false, false);
    let b = cmd.as_bytes();
    for i in 0..b.len().saturating_sub(1) {
        match b[i] {
            b'\'' if !in_d => in_s = !in_s,
            b'"' if !in_s => in_d = !in_d,
            b'&' if !in_s && !in_d && b[i + 1] == b'&' => {
                return Some(
                    "[PS5ASTFix #372] PowerShell 5.1 rejects `&&`; use `; if ($?) { ... }`.",
                );
            }
            b'|' if !in_s && !in_d && b[i + 1] == b'|' => {
                return Some(
                    "[PS5ASTFix #372] PowerShell 5.1 rejects `||`; use `; if (-not $?) { ... }`.",
                );
            }
            _ => {}
        }
    }
    None
}

/// Detects added test skip or focus directives in unified diff lines.
#[must_use]
pub fn check_test_relaxation(diff: &str) -> Option<&'static str> {
    for line in diff.lines() {
        if let Some(added) = line.strip_prefix('+') {
            if added.starts_with("++") {
                continue;
            }
            if added.contains(".skip(")
                || added.contains(".only(")
                || added.contains("@pytest.mark.skip")
                || added.contains("@unittest.skip")
            {
                return Some("[TestRelax #472] Added test skip/only directive detected in diff.");
            }
        }
    }
    None
}

fn resolve_bgrep_bin_from(custom_bin: Option<&str>, local_app_data: Option<&str>) -> PathBuf {
    if let Some(raw) = custom_bin {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && Path::new(trimmed).is_file() {
            return PathBuf::from(trimmed);
        }
    }
    if let Some(raw) = local_app_data {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let candidate = PathBuf::from(trimmed)
                .join("Programs")
                .join("Blood")
                .join("bin")
                .join("bgrep.exe");
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    PathBuf::from("bgrep")
}

fn resolve_bgrep_bin() -> PathBuf {
    let custom = std::env::var("BLOOD_BGREP_BIN").ok();
    let local_app_data = std::env::var("LOCALAPPDATA").ok();
    resolve_bgrep_bin_from(custom.as_deref(), local_app_data.as_deref())
}

fn classify_bgrep_failure(code: i32, stderr: &[u8]) -> String {
    let low = String::from_utf8_lossy(stderr).to_ascii_lowercase();
    if low.contains("regex") || low.contains("pattern") {
        format!("bgrep search failed: invalid pattern (exit code {code})")
    } else if low.contains("no such file")
        || low.contains("not found")
        || low.contains("cannot find")
        || low.contains("os error 2")
        || low.contains("os error 3")
    {
        format!("bgrep search failed: search path not found (exit code {code})")
    } else if low.contains("permission denied")
        || low.contains("access is denied")
        || low.contains("os error 5")
    {
        format!("bgrep search failed: permission denied (exit code {code})")
    } else if low.contains("unrecognized")
        || low.contains("unknown")
        || low.contains("unexpected")
        || low.contains("flag")
        || low.contains("option")
    {
        format!("bgrep search failed: invalid arguments (exit code {code})")
    } else {
        format!("bgrep search failed (exit code {code})")
    }
}

fn interpret_bgrep_output(
    exit_code: Option<i32>,
    stdout: &[u8],
    stderr: &[u8],
) -> Result<Vec<String>, String> {
    match exit_code {
        Some(0) => Ok(String::from_utf8_lossy(stdout)
            .lines()
            .take(25)
            .map(ToString::to_string)
            .collect()),
        Some(1) if stderr.is_empty() => Ok(Vec::new()),
        Some(1) => Err("bgrep search failed (exit code 1)".to_string()),
        Some(code) => Err(classify_bgrep_failure(code, stderr)),
        None => Err("bgrep search terminated by signal".to_string()),
    }
}

/// Runs Blood `bgrep` against `cwd` for `query` and returns up to 25 matching lines.
///
/// Uses `--` as a literal argument boundary so queries or paths beginning with `-`
/// are never parsed as `bgrep` flags. Valid searches with zero matches (exit code `1`
/// with empty stderr) return `Ok(Vec::new())`.
///
/// # Errors
///
/// Returns a sanitized error message without raw `stderr` when `query` or `cwd` is
/// empty/invalid, when `bgrep` cannot be executed, or when `bgrep` exits with a
/// non-success error status.
pub fn blood_search(query: &str, cwd: &str) -> Result<Vec<String>, String> {
    if query.trim().is_empty() {
        return Err("search query must not be empty".to_string());
    }
    if cwd.trim().is_empty() {
        return Err("search path must not be empty".to_string());
    }
    if cwd.trim() == "-" {
        return Err("search path must be a filesystem path".to_string());
    }
    if query.contains('\0') || cwd.contains('\0') {
        return Err("search arguments must not contain nul bytes".to_string());
    }

    let bin = resolve_bgrep_bin();
    let out = Command::new(bin)
        .stdin(Stdio::null())
        .args([
            "--no-config",
            "--color",
            "never",
            "-n",
            "--max-count",
            "20",
            "--",
            query,
            cwd,
        ])
        .output()
        .map_err(|e| match e.kind() {
            io::ErrorKind::NotFound => "bgrep executable not found".to_string(),
            io::ErrorKind::PermissionDenied => "bgrep execution permission denied".to_string(),
            _ => "bgrep execution failed".to_string(),
        })?;

    interpret_bgrep_output(out.status.code(), &out.stdout, &out.stderr)
}

fn dispatch_search(spec: &EngineSpec, arg: &str, meta: EngineOperationalMeta) -> Value {
    dispatch_search_in(spec, arg, ".", meta)
}

fn dispatch_search_in(
    spec: &EngineSpec,
    arg: &str,
    cwd: &str,
    meta: EngineOperationalMeta,
) -> Value {
    if arg.trim().is_empty() {
        return json!({
            "ok": false,
            "id": spec.id,
            "slug": spec.slug,
            "gen": spec.gen,
            "runtime": "rust+blood",
            "status": "missing_input",
            "verdict": "missing_input",
            "error": "Missing required search query argument",
            "operational": meta.to_json()
        });
    }
    match blood_search(arg, cwd) {
        Ok(lines) => json!({
            "ok": true,
            "id": spec.id,
            "slug": spec.slug,
            "gen": spec.gen,
            "runtime": "rust+blood",
            "status": "ok",
            "matches": lines,
            "operational": meta.to_json()
        }),
        Err(e) => json!({
            "ok": false,
            "id": spec.id,
            "slug": spec.slug,
            "gen": spec.gen,
            "runtime": "rust+blood",
            "status": "unavailable",
            "verdict": "unavailable",
            "error": e,
            "operational": meta.to_json()
        }),
    }
}

fn dispatch_non_executable(spec: &EngineSpec, meta: EngineOperationalMeta) -> Value {
    let (runtime, status, verdict, error) = match meta.kind {
        DispatchKind::FusionUnavailable => (
            "unavailable",
            "unavailable",
            "unavailable",
            "Fusion engine is catalog-only and not executable in v11_hotpath",
        ),
        DispatchKind::OtherEngineModule => (
            "unavailable",
            "unavailable",
            "unavailable",
            "Engine is implemented in another sb-engine module and not executable via v11_hotpath::run_engine",
        ),
        _ => (
            "rust-catalog",
            "catalog_only",
            "unimplemented",
            "Engine is catalog-only and not executable via v11_hotpath::run_engine",
        ),
    };
    json!({
        "ok": false,
        "id": spec.id,
        "slug": spec.slug,
        "gen": spec.gen,
        "runtime": runtime,
        "status": status,
        "verdict": verdict,
        "summary": spec.summary,
        "error": error,
        "operational": meta.to_json()
    })
}

/// Dispatches an engine by numeric ID or slug without synthesizing passes for unimplemented entries.
pub fn run_engine(token: &str, arg: &str) -> Value {
    let Some(spec) = find_engine(token) else {
        return json!({
            "ok": false,
            "status": "unknown_engine",
            "verdict": "unavailable",
            "error": format!("Unknown engine: {token}"),
            "totalEngines": TOTAL_ENGINES
        });
    };
    let meta = engine_operational_meta(spec.id);
    match spec.id {
        44 | 191 | 471 | 483 | 484 | 721..=770 => recovery::evaluate(spec, arg, meta),
        _ => dispatch_leaf(spec, arg, meta),
    }
}

fn dispatch_leaf(spec: &EngineSpec, arg: &str, meta: EngineOperationalMeta) -> Value {
    match spec.id {
        146 | 485 | 679 => demand::evaluate(spec, arg, meta),
        275 => json!({
            "ok": true,
            "id": 275,
            "slug": spec.slug,
            "gen": spec.gen,
            "runtime": "rust-native",
            "status": "ok",
            "ephemeral": is_ephemeral_path(arg),
            "operational": meta.to_json()
        }),
        276 => {
            let (real, cat) = is_real_verification_cmd(arg);
            json!({
                "ok": true,
                "id": 276,
                "slug": spec.slug,
                "gen": spec.gen,
                "runtime": "rust-native",
                "status": "ok",
                "real": real,
                "category": cat,
                "operational": meta.to_json()
            })
        }
        372 => {
            let hint = check_ps5_pitfalls(arg);
            let ok = hint.is_none();
            json!({
                "ok": ok,
                "id": 372,
                "slug": spec.slug,
                "gen": spec.gen,
                "runtime": "rust-native",
                "status": if ok { "ok" } else { "violation" },
                "verdict": if ok { "pass" } else { "fail" },
                "hint": hint,
                "operational": meta.to_json()
            })
        }
        381 => {
            let hint = check_watch_mode(arg);
            let ok = hint.is_none();
            json!({
                "ok": ok,
                "id": 381,
                "slug": spec.slug,
                "gen": spec.gen,
                "runtime": "rust-native",
                "status": if ok { "ok" } else { "violation" },
                "verdict": if ok { "pass" } else { "fail" },
                "hint": hint,
                "operational": meta.to_json()
            })
        }
        472 => {
            let hit = check_test_relaxation(arg).or_else(|| recovery::weakening(arg));
            let ok = hit.is_none();
            json!({
                "ok": ok,
                "id": 472,
                "slug": spec.slug,
                "gen": spec.gen,
                "runtime": "rust-native",
                "status": if ok { "ok" } else { "violation" },
                "verdict": if ok { "pass" } else { "fail" },
                "finding": hit,
                "operational": meta.to_json()
            })
        }
        187 => {
            let has_em_dash = arg.contains('\u{2014}');
            let ok = !has_em_dash;
            json!({
                "ok": ok,
                "id": 187,
                "slug": spec.slug,
                "gen": spec.gen,
                "runtime": "rust-native",
                "status": if ok { "ok" } else { "violation" },
                "verdict": if ok { "pass" } else { "fail" },
                "has_em_dash": has_em_dash,
                "operational": meta.to_json()
            })
        }
        6 | 280 | 368 => dispatch_search(spec, arg, meta),
        _ => dispatch_non_executable(spec, meta),
    }
}

struct OperationalCounts {
    rust_native: usize,
    rust_blood_search: usize,
    other_engine_modules: usize,
    fusion_unavailable: usize,
    catalog_only_unverified: usize,
    known_test_evidence: usize,
    unknown_test_evidence: usize,
}

impl OperationalCounts {
    fn compute() -> Self {
        let mut c = Self {
            rust_native: 0,
            rust_blood_search: 0,
            other_engine_modules: 0,
            fusion_unavailable: 0,
            catalog_only_unverified: 0,
            known_test_evidence: 0,
            unknown_test_evidence: 0,
        };
        for e in CATALOG {
            let meta = engine_operational_meta(e.id);
            match meta.kind {
                DispatchKind::RustNative => c.rust_native += 1,
                DispatchKind::RustBloodSearch => c.rust_blood_search += 1,
                DispatchKind::OtherEngineModule => c.other_engine_modules += 1,
                DispatchKind::FusionUnavailable => c.fusion_unavailable += 1,
                DispatchKind::CatalogOnly => c.catalog_only_unverified += 1,
            }
            if meta.test_evidence == "unknown" {
                c.unknown_test_evidence += 1;
            } else {
                c.known_test_evidence += 1;
            }
        }
        c
    }

    fn dispatcher_executable(&self) -> usize {
        self.rust_native + self.rust_blood_search
    }
}

/// Renders either a full annotated catalog listing or a non-inflated JSON summary.
#[must_use]
pub fn render_catalog_summary(show_all: bool) -> String {
    let op = OperationalCounts::compute();
    if show_all {
        let mut out = format!(
            "Super-Brain Engine Catalog ({TOTAL_ENGINES} catalog entries: {} dispatcher-executable, {} other-module, {} fusion-unavailable, {} catalog-only)\n",
            op.dispatcher_executable(),
            op.other_engine_modules,
            op.fusion_unavailable,
            op.catalog_only_unverified
        );
        for e in CATALOG {
            let meta = engine_operational_meta(e.id);
            out.push_str(&format!(
                "  #{:<3} [{:<3}] [{:<19}] {:<24} {}\n",
                e.id,
                e.gen,
                meta.kind.as_str(),
                e.slug,
                e.summary
            ));
        }
        return out;
    }
    let mut counts = serde_json::Map::new();
    for gen in ["v6", "v7", "v8", "v9", "v10", "v11"] {
        let c = CATALOG.iter().filter(|e| e.gen == gen).count();
        counts.insert(gen.to_string(), json!(c));
    }
    serde_json::to_string_pretty(&json!({
        "totalEngines": TOTAL_ENGINES,
        "catalogEntries": TOTAL_ENGINES,
        "runtime": "rust+blood",
        "runtimeScope": "partial_dispatcher_and_catalog_metadata",
        "byGeneration": counts,
        "operationalCounts": {
            "dispatcherExecutable": op.dispatcher_executable(),
            "rustNative": op.rust_native,
            "rustBloodSearch": op.rust_blood_search,
            "otherEngineModules": op.other_engine_modules,
            "fusionUnavailable": op.fusion_unavailable,
            "catalogOnlyUnverified": op.catalog_only_unverified,
            "knownTestEvidence": op.known_test_evidence,
            "unknownTestEvidence": op.unknown_test_evidence
        }
    }))
    .unwrap_or_else(|_| "{}".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    const NATIVE_IDS: &[u16] = &[
        679, 146, 485, 44, 191, 471, 483, 484, 721, 187, 275, 276, 372, 381, 472,
    ];
    const SEARCH_IDS: &[u16] = &[6, 280, 368];
    const OTHER_MODULE_IDS: &[u16] = &[5, 8, 9, 10, 12, 35];

    #[test]
    fn exact_760_catalog_and_hotpaths() {
        assert_eq!(CATALOG.len(), 760);
        assert!(find_engine("1").is_some());
        assert!(find_engine("271").is_some());
        assert!(find_engine("770").is_some());
        assert!(is_ephemeral_path(r"C:\tmp\.t3\scratch\a.py"));
        assert!(is_real_verification_cmd("cargo test").0);
        assert!(!is_real_verification_cmd("Start-Sleep 1").0);
        assert!(check_ps5_pitfalls("a && b").is_some());
        assert!(check_ps5_pitfalls(r#"echo "a && b""#).is_none());
        assert!(check_watch_mode("npx vitest").is_some());
        assert!(check_test_relaxation("+ it.skip('x')").is_some());
    }

    #[test]
    fn no_synthetic_success_across_all_760_catalog_entries() {
        let mut executable_count = 0usize;
        let mut fusion_count = 0usize;
        let mut other_module_count = 0usize;
        let mut catalog_only_count = 0usize;

        for spec in CATALOG {
            let meta = engine_operational_meta(spec.id);
            let is_native = NATIVE_IDS.contains(&spec.id);
            let is_search = SEARCH_IDS.contains(&spec.id);
            let is_other = OTHER_MODULE_IDS.contains(&spec.id);
            let is_fusion = (721..=770).contains(&spec.id);

            if is_native || is_search {
                executable_count += 1;
                assert!(
                    meta.executable_in_dispatcher,
                    "id {} should be executable",
                    spec.id
                );
                assert_ne!(meta.implementation, "unknown");
                assert_ne!(meta.trigger, "unknown");
                assert_ne!(meta.inputs, "unknown");
                assert_ne!(meta.test_evidence, "unknown");
                continue;
            }

            assert!(
                !meta.executable_in_dispatcher,
                "id {} must not claim dispatcher execution",
                spec.id
            );

            for arg in ["", "sample-input"] {
                let res = run_engine(&spec.id.to_string(), arg);
                assert_eq!(
                    res["ok"], false,
                    "id {} synthesized ok:true for arg={arg:?}",
                    spec.id
                );
                assert_eq!(res["id"], spec.id);
                assert_eq!(res["slug"], spec.slug);
                assert_eq!(res["gen"], spec.gen);
                assert_eq!(res["summary"], spec.summary);
                assert!(
                    res["runtime"].is_string(),
                    "id {} missing runtime key",
                    spec.id
                );
                assert!(
                    res["error"].as_str().is_some_and(|s| !s.is_empty()),
                    "id {} missing explicit error",
                    spec.id
                );
                assert_ne!(
                    res["verdict"].as_str(),
                    Some("pass"),
                    "id {} must never emit passing verdict",
                    spec.id
                );

                let op = &res["operational"];
                assert_eq!(op["executable_in_dispatcher"], false);
                assert_eq!(op["implementation"], meta.implementation);
                assert_eq!(op["trigger"], meta.trigger);
                assert_eq!(op["inputs"], meta.inputs);
                assert_eq!(op["test_evidence"], meta.test_evidence);

                if is_fusion {
                    assert_eq!(res["status"], "unavailable");
                    assert_eq!(res["verdict"], "unavailable");
                    assert_eq!(op["implementation"], "unknown");
                    assert_eq!(op["trigger"], "unknown");
                    assert_eq!(op["inputs"], "unknown");
                    assert_eq!(op["test_evidence"], "unknown");
                } else if is_other {
                    assert_eq!(res["status"], "unavailable");
                    assert_eq!(res["verdict"], "unavailable");
                    assert_ne!(op["implementation"], "unknown");
                    assert_ne!(op["trigger"], "unknown");
                    assert_ne!(op["inputs"], "unknown");
                } else {
                    assert_eq!(res["status"], "catalog_only");
                    assert_eq!(res["verdict"], "unimplemented");
                    assert_eq!(op["implementation"], "unknown");
                    assert_eq!(op["trigger"], "unknown");
                    assert_eq!(op["inputs"], "unknown");
                    assert_eq!(op["test_evidence"], "unknown");
                }
            }

            if is_fusion {
                fusion_count += 1;
            } else if is_other {
                other_module_count += 1;
            } else {
                catalog_only_count += 1;
            }
        }

        assert_eq!(executable_count, 18);
        assert_eq!(fusion_count, 49);
        assert_eq!(other_module_count, 6);
        assert_eq!(catalog_only_count, 687);
        assert_eq!(
            executable_count + fusion_count + other_module_count + catalog_only_count,
            TOTAL_ENGINES
        );
    }

    #[test]
    fn native_hotpaths_preserve_behavior_and_keys() {
        let r275_yes = run_engine("275", r"C:\tmp\.t3\scratch\a.py");
        assert_eq!(r275_yes["ok"], true);
        assert_eq!(r275_yes["id"], 275);
        assert_eq!(r275_yes["slug"], "scratchmute");
        assert_eq!(r275_yes["runtime"], "rust-native");
        assert_eq!(r275_yes["status"], "ok");
        assert_eq!(r275_yes["ephemeral"], true);
        assert_eq!(r275_yes["operational"]["executable_in_dispatcher"], true);

        let r275_no = run_engine("scratchmute", "src/main.rs");
        assert_eq!(r275_no["ok"], true);
        assert_eq!(r275_no["ephemeral"], false);

        let r276_real = run_engine("276", "cargo test --offline");
        assert_eq!(r276_real["ok"], true);
        assert_eq!(r276_real["id"], 276);
        assert_eq!(r276_real["slug"], "prooffilter");
        assert_eq!(r276_real["runtime"], "rust-native");
        assert_eq!(r276_real["real"], true);
        assert_eq!(r276_real["category"], "cargo_test");

        let r276_empty = run_engine("#276", "");
        assert_eq!(r276_empty["ok"], true);
        assert_eq!(r276_empty["real"], false);
        assert_eq!(r276_empty["category"], "empty");

        let r372_bad = run_engine("372", "echo hi && dir");
        assert_eq!(r372_bad["ok"], false);
        assert_eq!(r372_bad["runtime"], "rust-native");
        assert_eq!(r372_bad["status"], "violation");
        assert_eq!(r372_bad["verdict"], "fail");
        assert!(r372_bad["hint"]
            .as_str()
            .is_some_and(|s| s.contains("PS5ASTFix")));

        let r372_ok = run_engine("ps5_ast_fix", r#"echo "a && b""#);
        assert_eq!(r372_ok["ok"], true);
        assert_eq!(r372_ok["verdict"], "pass");
        assert!(r372_ok["hint"].is_null());

        let r381_bad = run_engine("381", "npx vitest");
        assert_eq!(r381_bad["ok"], false);
        assert_eq!(r381_bad["runtime"], "rust-native");
        assert_eq!(r381_bad["verdict"], "fail");
        assert!(r381_bad["hint"]
            .as_str()
            .is_some_and(|s| s.contains("WatchKiller")));

        let r381_ok = run_engine("watch_mode_killer", "npx vitest run");
        assert_eq!(r381_ok["ok"], true);
        assert_eq!(r381_ok["verdict"], "pass");
        assert!(r381_ok["hint"].is_null());

        let r472_bad = run_engine("472", "+ it.skip('disabled')");
        assert_eq!(r472_bad["ok"], false);
        assert_eq!(r472_bad["runtime"], "rust-native");
        assert_eq!(r472_bad["verdict"], "fail");
        assert!(r472_bad["finding"]
            .as_str()
            .is_some_and(|s| s.contains("TestRelax")));

        let r472_ok = run_engine("test_relax_guard", "+ assert_eq!(1, 1);");
        assert_eq!(r472_ok["ok"], true);
        assert_eq!(r472_ok["verdict"], "pass");
        assert!(r472_ok["finding"].is_null());

        let r187_bad = run_engine("187", "bad \u{2014} dash");
        assert_eq!(r187_bad["ok"], false);
        assert_eq!(r187_bad["runtime"], "rust-native");
        assert_eq!(r187_bad["has_em_dash"], true);
        assert_eq!(r187_bad["verdict"], "fail");

        let r187_ok = run_engine("emstrip", "clean text");
        assert_eq!(r187_ok["ok"], true);
        assert_eq!(r187_ok["has_em_dash"], false);
        assert_eq!(r187_ok["verdict"], "pass");
    }

    fn bgrep_installed() -> bool {
        Command::new(resolve_bgrep_bin())
            .arg("--version")
            .stdin(Stdio::null())
            .output()
            .is_ok_and(|o| o.status.success())
    }

    #[test]
    fn search_engines_require_input_and_preserve_dispatch() {
        for token in [
            "6",
            "280",
            "368",
            "index",
            "ramindex",
            "tri_codex_fast_search",
        ] {
            for blank in ["", "   ", "\t\n"] {
                let res = run_engine(token, blank);
                assert_eq!(res["ok"], false, "token={token} blank={blank:?} must fail");
                assert_eq!(res["runtime"], "rust+blood");
                assert_eq!(res["status"], "missing_input");
                assert_eq!(res["verdict"], "missing_input");
                assert!(res["error"].as_str().is_some_and(|s| !s.is_empty()));
                assert_eq!(res["operational"]["executable_in_dispatcher"], true);
            }
        }

        let fixture = TempFixtureDir::new("dispatch");
        fixture.write_file("needle.txt", "known_dispatch_token line one\n");
        let installed = bgrep_installed();

        for token in ["6", "280", "368"] {
            let spec = find_engine(token).expect("search engine spec must exist");
            let meta = engine_operational_meta(spec.id);
            let res = dispatch_search_in(spec, "known_dispatch_token", fixture.as_str(), meta);
            assert_eq!(res["id"], spec.id);
            assert_eq!(res["slug"], spec.slug);
            assert_eq!(res["gen"], spec.gen);
            assert_eq!(res["runtime"], "rust+blood");
            assert_eq!(res["operational"]["executable_in_dispatcher"], true);

            if installed {
                assert_eq!(
                    res["ok"], true,
                    "token={token} should succeed when bgrep works"
                );
                assert_eq!(res["status"], "ok");
                let matches = res["matches"].as_array().expect("matches array expected");
                assert!(
                    matches.iter().any(|m| m
                        .as_str()
                        .is_some_and(|s| s.contains("known_dispatch_token"))),
                    "token={token} expected real bgrep match for known_dispatch_token"
                );

                let empty = dispatch_search_in(spec, "zzz_absent_token", fixture.as_str(), meta);
                assert_eq!(empty["ok"], true);
                assert_eq!(empty["status"], "ok");
                assert_eq!(empty["matches"].as_array().expect("matches array").len(), 0);

                let opt = dispatch_search_in(spec, "--help", fixture.as_str(), meta);
                assert_eq!(opt["ok"], true);
                assert_eq!(opt["status"], "ok");
                assert_eq!(opt["matches"].as_array().expect("matches array").len(), 0);

                let bad = run_engine(token, "[unclosed");
                assert_eq!(bad["ok"], false);
                assert_eq!(bad["runtime"], "rust+blood");
                assert_eq!(bad["status"], "unavailable");
                assert_eq!(bad["verdict"], "unavailable");
                let err = bad["error"].as_str().expect("error string");
                assert!(err.contains("invalid pattern"), "unexpected error: {err}");
                assert!(!err.contains("bytes 0.."));
            } else {
                assert_eq!(res["ok"], false);
                assert_eq!(res["status"], "unavailable");
                assert_eq!(res["verdict"], "unavailable");
                assert!(res["error"].as_str().is_some_and(|s| !s.is_empty()));
            }
        }
    }

    #[test]
    fn unknown_engine_and_other_module_evidence_are_honest() {
        let unk = run_engine("does_not_exist_9999", "x");
        assert_eq!(unk["ok"], false);
        assert_eq!(unk["status"], "unknown_engine");
        assert_eq!(unk["verdict"], "unavailable");
        assert_eq!(unk["totalEngines"], TOTAL_ENGINES);
        assert!(unk["error"]
            .as_str()
            .is_some_and(|s| s.contains("Unknown engine")));

        assert_eq!(engine_operational_meta(5).test_evidence, "unknown");
        assert_eq!(engine_operational_meta(8).test_evidence, "unknown");
        assert_ne!(engine_operational_meta(9).test_evidence, "unknown");
        assert_ne!(engine_operational_meta(10).test_evidence, "unknown");
        assert_ne!(engine_operational_meta(12).test_evidence, "unknown");
        assert_ne!(engine_operational_meta(35).test_evidence, "unknown");
        assert_ne!(engine_operational_meta(44).test_evidence, "unknown");
        assert_eq!(engine_operational_meta(0).kind, DispatchKind::CatalogOnly);
        assert_eq!(
            engine_operational_meta(9999).kind,
            DispatchKind::CatalogOnly
        );
    }

    #[test]
    fn catalog_summary_is_not_inflated_and_preserves_keys() {
        let raw = render_catalog_summary(false);
        let v: Value = serde_json::from_str(&raw).expect("summary must be valid JSON");
        assert_eq!(v["totalEngines"], TOTAL_ENGINES);
        assert_eq!(v["catalogEntries"], TOTAL_ENGINES);
        assert_eq!(v["runtime"], "rust+blood");
        assert_eq!(v["runtimeScope"], "partial_dispatcher_and_catalog_metadata");

        let by_gen = v["byGeneration"].as_object().expect("byGeneration map");
        let gen_sum: u64 = by_gen.values().filter_map(Value::as_u64).sum();
        assert_eq!(gen_sum as usize, TOTAL_ENGINES);

        let op = &v["operationalCounts"];
        assert_eq!(op["dispatcherExecutable"], 18);
        assert_eq!(op["rustNative"], 15);
        assert_eq!(op["rustBloodSearch"], 3);
        assert_eq!(op["otherEngineModules"], 6);
        assert_eq!(op["fusionUnavailable"], 49);
        assert_eq!(op["catalogOnlyUnverified"], 687);
        assert_eq!(op["knownTestEvidence"], 22);
        assert_eq!(op["unknownTestEvidence"], 738);

        let all = render_catalog_summary(true);
        let first_line = all.lines().next().expect("header line");
        assert!(first_line.contains("760 catalog entries"));
        assert!(first_line.contains("18 dispatcher-executable"));
        assert!(first_line.contains("49 fusion-unavailable"));
        assert!(first_line.contains("687 catalog-only"));
        assert_eq!(all.lines().count(), TOTAL_ENGINES + 1);
    }

    struct TempFixtureDir {
        path: std::path::PathBuf,
    }

    impl TempFixtureDir {
        fn new(label: &str) -> Self {
            use std::sync::atomic::{AtomicU64, Ordering};
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "sb_v11_hotpath_{label}_{}_{}",
                std::process::id(),
                seq
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("create temp fixture dir");
            Self { path: dir }
        }

        fn write_file(&self, name: &str, contents: &str) -> std::path::PathBuf {
            let file = self.path.join(name);
            std::fs::write(&file, contents).expect("write fixture file");
            file
        }

        fn as_str(&self) -> &str {
            self.path
                .to_str()
                .expect("temp fixture path must be valid UTF-8")
        }
    }

    impl Drop for TempFixtureDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn blood_search_positive_negative_and_boundary_behavior() {
        let fixture = TempFixtureDir::new("search");
        fixture.write_file(
            "sample.txt",
            "known_alpha_match_token line one\n--leading-dash-literal line two\nregex_hit_42 line three\n",
        );
        let mut many = String::new();
        for i in 1..=30 {
            many.push_str(&format!("capped_entry_{i}\n"));
        }
        fixture.write_file("many.txt", &many);
        let empty_dir = fixture.path.join("empty_sub");
        std::fs::create_dir_all(&empty_dir).expect("create empty subdir");

        // Input guards before spawning.
        assert!(blood_search("", fixture.as_str()).is_err());
        assert!(blood_search("   ", fixture.as_str()).is_err());
        assert!(blood_search("known_alpha_match_token", "").is_err());
        assert!(blood_search("known_alpha_match_token", "-").is_err());
        assert!(blood_search("bad\0query", fixture.as_str()).is_err());

        if !bgrep_installed() {
            let err = blood_search("known_alpha_match_token", fixture.as_str())
                .expect_err("missing bgrep must return Err");
            assert!(!err.is_empty());
            return;
        }
        eprintln!(
            "bgrep_live_verified=true bin={}",
            resolve_bgrep_bin().display()
        );

        // Known positive match on isolated fixture.
        let hit = blood_search("known_alpha_match_token", fixture.as_str())
            .expect("installed bgrep should match known fixture token");
        assert_eq!(hit.len(), 1, "expected exactly 1 match, got {hit:?}");
        assert!(hit[0].contains("known_alpha_match_token"));
        assert!(hit[0].contains(":1:"));

        // Regex match works.
        let re_hit = blood_search("regex_hit_[0-9]+", fixture.as_str())
            .expect("installed bgrep should match valid regex");
        assert_eq!(re_hit.len(), 1);
        assert!(re_hit[0].contains("regex_hit_42"));

        // Leading-dash query matches literally instead of being parsed as an option.
        let dash_hit = blood_search("--leading-dash-literal", fixture.as_str())
            .expect("leading-dash query must not be treated as a bgrep flag");
        assert_eq!(
            dash_hit.len(),
            1,
            "expected literal dash match, got {dash_hit:?}"
        );
        assert!(dash_hit[0].contains("--leading-dash-literal"));

        // Option-like queries `--help` / `--version` must return valid empty results, not tool text.
        for opt_like in ["--help", "--version", "--files"] {
            let opt_res = blood_search(opt_like, fixture.as_str())
                .expect("option-like query must return empty result when absent");
            assert!(
                opt_res.is_empty(),
                "option injection detected: {opt_like} returned {opt_res:?}"
            );
        }

        // Valid no-match preserves empty Vec on exit status 1 (non-empty and empty dir).
        let empty = blood_search("zzz_definitely_absent_token_999", fixture.as_str())
            .expect("valid no-match must return Ok(vec![])");
        assert!(empty.is_empty());
        let empty_dir_res = blood_search(
            "known_alpha_match_token",
            empty_dir.to_str().expect("utf8 empty dir"),
        )
        .expect("valid empty dir search must return Ok(vec![])");
        assert!(empty_dir_res.is_empty());

        // Max-count limit respected (20 per file, <= 25 total).
        let capped =
            blood_search("capped_entry_", fixture.as_str()).expect("capped query should succeed");
        assert_eq!(capped.len(), 20);

        // Invalid regex must propagate as Err without leaking raw stderr details.
        let bad_re = blood_search("[unclosed", fixture.as_str())
            .expect_err("invalid regex must return Err, not Ok([])");
        assert!(
            bad_re.contains("invalid pattern"),
            "unexpected error: {bad_re}"
        );
        assert!(
            !bad_re.contains("bytes 0..") && !bad_re.contains("character class"),
            "raw stderr leaked in invalid regex error: {bad_re}"
        );

        // Missing path must propagate as Err without leaking filesystem path/stderr.
        let missing = fixture.path.join("secret_missing_sentinel_dir");
        let missing_str = missing.to_str().expect("utf8 missing path");
        let bad_path = blood_search("known_alpha_match_token", missing_str)
            .expect_err("missing path must return Err, not Ok([])");
        assert!(
            bad_path.contains("search path not found"),
            "unexpected error: {bad_path}"
        );
        assert!(
            !bad_path.contains("secret_missing_sentinel_dir") && !bad_path.contains("No such file"),
            "sensitive path/stderr leaked in missing path error: {bad_path}"
        );
    }

    #[test]
    fn blood_search_output_classification_redacts_stderr_and_portable_lookup() {
        let ok_lines = interpret_bgrep_output(Some(0), b"a.txt:1:one\nb.txt:2:two\n", b"")
            .expect("exit 0 must succeed");
        assert_eq!(ok_lines, vec!["a.txt:1:one", "b.txt:2:two"]);

        let many_stdout = (1..=30).map(|i| format!("f:{i}:x\n")).collect::<String>();
        let capped = interpret_bgrep_output(Some(0), many_stdout.as_bytes(), b"")
            .expect("exit 0 cap must succeed");
        assert_eq!(capped.len(), 25);

        let no_match = interpret_bgrep_output(Some(1), b"", b"")
            .expect("exit 1 with empty stderr is a valid empty result");
        assert!(no_match.is_empty());

        let err1 = interpret_bgrep_output(Some(1), b"", b"SENSITIVE_STDERR_SECRET_123")
            .expect_err("exit 1 with non-empty stderr must fail");
        assert!(!err1.contains("SENSITIVE_STDERR_SECRET_123"));

        for (raw_stderr, expected_tag) in [
            (
                b"bgrep: regex: SENSITIVE_STDERR_SECRET_123".as_slice(),
                "invalid pattern",
            ),
            (
                b"bgrep: C:\\secret\\SENSITIVE_STDERR_SECRET_123: No such file or directory"
                    .as_slice(),
                "search path not found",
            ),
            (
                b"bgrep: C:\\secret\\SENSITIVE_STDERR_SECRET_123: Permission denied".as_slice(),
                "permission denied",
            ),
            (
                b"bgrep: unrecognized flag '--SENSITIVE_STDERR_SECRET_123'".as_slice(),
                "invalid arguments",
            ),
            (
                b"internal SENSITIVE_STDERR_SECRET_123".as_slice(),
                "exit code 2",
            ),
        ] {
            let err = interpret_bgrep_output(Some(2), b"", raw_stderr)
                .expect_err("exit 2 must propagate as Err");
            assert!(
                err.contains(expected_tag),
                "expected {expected_tag} in {err}"
            );
            assert!(
                !err.contains("SENSITIVE_STDERR_SECRET_123"),
                "stderr leaked into error: {err}"
            );
        }

        let sig_err = interpret_bgrep_output(None, b"", b"SENSITIVE_STDERR_SECRET_123")
            .expect_err("signal termination must propagate as Err");
        assert!(sig_err.contains("signal"));
        assert!(!sig_err.contains("SENSITIVE_STDERR_SECRET_123"));

        // Portable binary lookup precedence: BLOOD_BGREP_BIN > LOCALAPPDATA > "bgrep".
        let fixture = TempFixtureDir::new("lookup");
        let custom_bin = fixture.write_file("custom_bgrep.exe", "");
        let local_root = fixture.path.join("local");
        let local_bin_dir = local_root.join("Programs").join("Blood").join("bin");
        std::fs::create_dir_all(&local_bin_dir).expect("create local blood bin dir");
        let local_bin = local_bin_dir.join("bgrep.exe");
        std::fs::write(&local_bin, "").expect("write fake local bgrep");

        assert_eq!(
            resolve_bgrep_bin_from(custom_bin.to_str(), local_root.to_str()),
            custom_bin
        );
        assert_eq!(
            resolve_bgrep_bin_from(Some("   "), local_root.to_str()),
            local_bin
        );
        assert_eq!(
            resolve_bgrep_bin_from(
                Some(fixture.path.join("missing.exe").to_str().expect("utf8")),
                local_root.to_str()
            ),
            local_bin
        );
        assert_eq!(
            resolve_bgrep_bin_from(
                None,
                Some(fixture.path.join("no_blood").to_str().expect("utf8"))
            ),
            PathBuf::from("bgrep")
        );
    }
}
