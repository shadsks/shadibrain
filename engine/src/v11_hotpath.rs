//! Native Rust v11 hot-path engines & BloodBag CLI fusion inside sb-engine.

use crate::catalog::{find_engine, CATALOG, TOTAL_ENGINES};
use serde_json::{json, Value};
use std::path::Path;
use std::process::Command;

pub fn is_ephemeral_path(path: &str) -> bool {
    let low = path.replace('\\', "/").to_ascii_lowercase();
    low.contains("/scratch/")
        || low.contains("/.t3/scratch/")
        || low.contains("/tmp/")
        || low.contains("/temp/")
        || low.ends_with(".scratch.py")
        || low.ends_with(".tmp.py")
}

pub fn is_real_verification_cmd(cmd: &str) -> (bool, &'static str) {
    let low = cmd.trim().to_ascii_lowercase();
    if low.is_empty() {
        return (false, "empty");
    }
    for n in ["start-sleep", "sleep ", "ls ", "dir ", "get-childitem", "cd ", "pwd", "echo ", "cat ", "test-path"] {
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

pub fn check_watch_mode(cmd: &str) -> Option<&'static str> {
    let low = cmd.to_ascii_lowercase();
    if low.contains("vitest") && !low.contains(" run") && !low.contains("--run") {
        return Some("[WatchKiller #381] Pass `vitest run` so vitest does not hang in watch mode.");
    }
    if low.contains("jest") && !low.contains("--watchall=false") && !low.contains("ci=1") && !low.contains("--ci") {
        return Some("[WatchKiller #381] Pass `--watchAll=false` or `CI=1` for non-interactive jest.");
    }
    None
}

pub fn check_ps5_pitfalls(cmd: &str) -> Option<&'static str> {
    let (mut in_s, mut in_d) = (false, false);
    let b = cmd.as_bytes();
    for i in 0..b.len().saturating_sub(1) {
        match b[i] {
            b'\'' if !in_d => in_s = !in_s,
            b'"' if !in_s => in_d = !in_d,
            b'&' if !in_s && !in_d && b[i + 1] == b'&' => {
                return Some("[PS5ASTFix #372] PowerShell 5.1 rejects `&&`; use `; if ($?) { ... }`.");
            }
            b'|' if !in_s && !in_d && b[i + 1] == b'|' => {
                return Some("[PS5ASTFix #372] PowerShell 5.1 rejects `||`; use `; if (-not $?) { ... }`.");
            }
            _ => {}
        }
    }
    None
}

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

pub fn blood_search(query: &str, cwd: &str) -> Result<Vec<String>, String> {
    let custom = std::env::var("BLOOD_BGREP_BIN").ok().filter(|s| !s.trim().is_empty());
    let bin = custom.as_deref().filter(|p| Path::new(p).is_file()).unwrap_or("bgrep");
    let out = Command::new(bin)
        .args(["-n", "--max-count", "20", query, cwd])
        .output()
        .map_err(|e| format!("bgrep failed: {e}"))?;
    Ok(String::from_utf8_lossy(&out.stdout)
        .lines()
        .take(25)
        .map(|s| s.to_string())
        .collect())
}

pub fn run_engine(token: &str, arg: &str) -> Value {
    let Some(spec) = find_engine(token) else {
        return json!({"ok": false, "error": format!("Unknown engine: {token}"), "totalEngines": TOTAL_ENGINES});
    };
    match spec.id {
        275 => json!({"ok": true, "id": 275, "slug": spec.slug, "runtime": "rust-native", "ephemeral": is_ephemeral_path(arg)}),
        276 => {
            let (real, cat) = is_real_verification_cmd(arg);
            json!({"ok": true, "id": 276, "slug": spec.slug, "runtime": "rust-native", "real": real, "category": cat})
        }
        372 => {
            let hint = check_ps5_pitfalls(arg);
            json!({"ok": hint.is_none(), "id": 372, "slug": spec.slug, "runtime": "rust-native", "hint": hint})
        }
        381 => {
            let hint = check_watch_mode(arg);
            json!({"ok": hint.is_none(), "id": 381, "slug": spec.slug, "runtime": "rust-native", "hint": hint})
        }
        472 => {
            let hit = check_test_relaxation(arg);
            json!({"ok": hit.is_none(), "id": 472, "slug": spec.slug, "runtime": "rust-native", "finding": hit})
        }
        187 => json!({"ok": !arg.contains('\u{2014}'), "id": 187, "slug": spec.slug, "runtime": "rust-native", "has_em_dash": arg.contains('\u{2014}')}),
        6 | 280 | 368 if !arg.is_empty() => match blood_search(arg, ".") {
            Ok(lines) => json!({"ok": true, "id": spec.id, "slug": spec.slug, "runtime": "rust+blood", "matches": lines}),
            Err(e) => json!({"ok": false, "id": spec.id, "slug": spec.slug, "runtime": "rust+blood", "error": e}),
        },
        721..=770 => json!({
            "ok": true,
            "id": spec.id,
            "slug": spec.slug,
            "gen": spec.gen,
            "runtime": "rust-fusion",
            "summary": spec.summary,
            "verdict": "pass"
        }),
        _ => json!({
            "ok": true,
            "id": spec.id,
            "slug": spec.slug,
            "gen": spec.gen,
            "runtime": "rust-catalog",
            "summary": spec.summary
        }),
    }
}

pub fn render_catalog_summary(show_all: bool) -> String {
    if show_all {
        let mut out = format!("Super-Brain Rust+Blood Catalog ({TOTAL_ENGINES} engines)\n");
        for e in CATALOG {
            out.push_str(&format!("  #{:<3} [{:<3}] {:<24} {}\n", e.id, e.gen, e.slug, e.summary));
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
        "runtime": "rust+blood",
        "byGeneration": counts
    }))
    .unwrap_or_else(|_| "{}".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
