use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::env;
use std::fs;

use std::path::PathBuf;

fn default_shadibrain_home() -> PathBuf {
    if let Ok(sb) = env::var("SHADIBRAIN_HOME") {
        if !sb.trim().is_empty() {
            return PathBuf::from(sb);
        }
    }
    let home = env::var("HOME")
        .or_else(|_| env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home).join(".claude").join("shadibrain")
}

fn read_json_env(env_key: &str, default_path: PathBuf) -> Option<Value> {
    let path = env::var(env_key)
        .ok()
        .filter(|v| !v.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or(default_path);
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn map_provider_pool(provider: &str) -> &str {
    match provider {
        "cc" | "claude" => "claudeAgent",
        other => other,
    }
}

fn is_account_healthy(acct: &Value) -> bool {
    let enabled = acct.get("enabled").and_then(Value::as_bool).unwrap_or(true);
    let status = acct.get("status").and_then(Value::as_str).unwrap_or("");
    enabled && matches!(status, "AVAILABLE" | "OK")
}

fn is_account_usable(acct: &Value) -> bool {
    let enabled = acct.get("enabled").and_then(Value::as_bool).unwrap_or(true);
    let status = acct.get("status").and_then(Value::as_str).unwrap_or("");
    enabled && matches!(status, "AVAILABLE" | "OK" | "NEAR_LIMIT")
}

fn collect_healthy_accounts(health: &Value) -> Vec<String> {
    let mut healthy = Vec::new();
    if let Some(accounts) = health.get("accounts").and_then(Value::as_object) {
        for (id, acct) in accounts {
            if is_account_healthy(acct) {
                healthy.push(id.clone());
            }
        }
    }
    healthy.sort();
    healthy
}

fn pool_has_account(health: &Value, pool: &str, require_healthy: bool) -> bool {
    let Some(accounts) = health.get("accounts").and_then(Value::as_object) else {
        return false;
    };
    accounts.values().any(|acct| {
        let acct_pool = acct.get("pool").and_then(Value::as_str).unwrap_or("");
        let acct_driver = acct.get("driver").and_then(Value::as_str).unwrap_or("");
        let matches_pool = acct_pool == pool || acct_driver == pool;
        if !matches_pool {
            return false;
        }
        if require_healthy {
            is_account_healthy(acct)
        } else {
            is_account_usable(acct)
        }
    })
}

fn quota_action_for_burn(burn_pct: u32) -> &'static str {
    if burn_pct >= 95 {
        "fallback_or_pause"
    } else if burn_pct >= 80 {
        "rotate_pool"
    } else {
        "proceed"
    }
}

pub fn resolve_route(route: &str, burn_pct: u32) -> Value {
    let matrix = read_json_env("SB_ROUTE_MATRIX", default_shadibrain_home().join("route-matrix.json"));
    let health = read_json_env("SB_ACCT_HEALTH", default_shadibrain_home().join("runtime").join("account-health.json"));

    let chain: Vec<Value> = matrix
        .as_ref()
        .and_then(|m| m.get("routes"))
        .and_then(|r| r.get(route))
        .and_then(|entry| entry.get("chain"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let healthy_accounts = health
        .as_ref()
        .map(collect_healthy_accounts)
        .unwrap_or_default();

    let quota_action = quota_action_for_burn(burn_pct);

    let selected_provider = if let Some(ref h) = health {
        let strict_pick = chain.iter().find(|item| {
            item.get("provider")
                .and_then(Value::as_str)
                .map(|p| pool_has_account(h, map_provider_pool(p), true))
                .unwrap_or(false)
        });
        let fallback_pick = if burn_pct < 95 {
            chain.iter().find(|item| {
                item.get("provider")
                    .and_then(Value::as_str)
                    .map(|p| pool_has_account(h, map_provider_pool(p), false))
                    .unwrap_or(false)
            })
        } else {
            None
        };
        strict_pick
            .or(fallback_pick)
            .cloned()
            .unwrap_or(Value::Null)
    } else {
        chain.first().cloned().unwrap_or(Value::Null)
    };

    json!({
        "route": route,
        "selected_provider": selected_provider,
        "fallback_chain": chain,
        "quota_action": quota_action,
        "healthy_accounts": healthy_accounts
    })
}

pub fn health_summary() -> Value {
    let Some(health) = read_json_env("SB_ACCT_HEALTH", default_shadibrain_home().join("runtime").join("account-health.json")) else {
        return json!({
            "available": false,
            "total": 0,
            "healthy": [],
            "near_limit": [],
            "unhealthy": [],
            "active": {}
        });
    };

    let mut healthy = Vec::new();
    let mut near_limit = Vec::new();
    let mut unhealthy = Vec::new();
    let mut by_status: BTreeMap<String, usize> = BTreeMap::new();

    if let Some(accounts) = health.get("accounts").and_then(Value::as_object) {
        for (id, acct) in accounts {
            let status = acct
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("UNKNOWN");
            *by_status.entry(status.to_string()).or_insert(0) += 1;
            if is_account_healthy(acct) {
                healthy.push(id.clone());
            } else if is_account_usable(acct) {
                near_limit.push(id.clone());
            } else {
                unhealthy.push(id.clone());
            }
        }
    }

    healthy.sort();
    near_limit.sort();
    unhealthy.sort();

    let total = healthy.len() + near_limit.len() + unhealthy.len();
    let active = health.get("active").cloned().unwrap_or_else(|| json!({}));
    let updated_at = health.get("updatedAt").cloned().unwrap_or(Value::Null);

    json!({
        "available": true,
        "updated_at": updated_at,
        "total": total,
        "healthy": healthy,
        "near_limit": near_limit,
        "unhealthy": unhealthy,
        "by_status": by_status,
        "active": active
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn resolve_route_handles_missing_files_safely() {
        let _guard = ENV_LOCK.lock().unwrap();
        env::set_var("SB_ROUTE_MATRIX", "__nonexistent_route_matrix__.json");
        env::set_var("SB_ACCT_HEALTH", "__nonexistent_account_health__.json");

        let res = resolve_route("edit", 50);
        assert_eq!(res["route"], "edit");
        assert_eq!(res["selected_provider"], Value::Null);
        assert_eq!(res["fallback_chain"].as_array().unwrap().len(), 0);
        assert_eq!(res["quota_action"], "proceed");
        assert_eq!(res["healthy_accounts"].as_array().unwrap().len(), 0);

        let summary = health_summary();
        assert_eq!(summary["available"], false);
        assert_eq!(summary["total"], 0);

        env::remove_var("SB_ROUTE_MATRIX");
        env::remove_var("SB_ACCT_HEALTH");
    }

    #[test]
    fn resolve_route_picks_first_healthy_provider_and_quota_actions() {
        let _guard = ENV_LOCK.lock().unwrap();
        let tmp = env::temp_dir();
        let matrix_path = tmp.join("sb_test_route_matrix.json");
        let health_path = tmp.join("sb_test_account_health.json");

        let matrix = json!({
            "routes": {
                "edit": {
                    "chain": [
                        { "via": "delegate", "provider": "antigravity", "model": "gemini-4-neon" },
                        { "via": "agent", "provider": "cc", "model": "opus" },
                        { "via": "delegate", "provider": "cursor", "model": "gpt-6.2-astra" }
                    ]
                }
            }
        });
        let health = json!({
            "updatedAt": "2026-12-29T00:00:00Z",
            "active": { "claudeAgent": "claudeAgent_2" },
            "accounts": {
                "antigravity": { "pool": "antigravity", "driver": "antigravity", "enabled": true, "status": "COOLDOWN" },
                "claudeAgent_2": { "pool": "claudeAgent", "driver": "claudeAgent", "enabled": true, "status": "AVAILABLE" },
                "cursor": { "pool": "cursor", "driver": "cursor", "enabled": true, "status": "NEAR_LIMIT" }
            }
        });

        fs::write(&matrix_path, matrix.to_string()).unwrap();
        fs::write(&health_path, health.to_string()).unwrap();

        env::set_var("SB_ROUTE_MATRIX", &matrix_path);
        env::set_var("SB_ACCT_HEALTH", &health_path);

        let res = resolve_route("edit", 85);
        assert_eq!(res["route"], "edit");
        assert_eq!(res["selected_provider"]["provider"], "cc");
        assert_eq!(res["selected_provider"]["model"], "opus");
        assert_eq!(res["quota_action"], "rotate_pool");
        assert_eq!(res["healthy_accounts"], json!(["claudeAgent_2"]));
        assert_eq!(res["fallback_chain"].as_array().unwrap().len(), 3);

        let res_high = resolve_route("edit", 98);
        assert_eq!(res_high["quota_action"], "fallback_or_pause");

        let summary = health_summary();
        assert_eq!(summary["available"], true);
        assert_eq!(summary["total"], 3);
        assert_eq!(summary["healthy"], json!(["claudeAgent_2"]));
        assert_eq!(summary["near_limit"], json!(["cursor"]));
        assert_eq!(summary["unhealthy"], json!(["antigravity"]));

        env::remove_var("SB_ROUTE_MATRIX");
        env::remove_var("SB_ACCT_HEALTH");
        let _ = fs::remove_file(matrix_path);
        let _ = fs::remove_file(health_path);
    }
}
