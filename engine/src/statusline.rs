use crate::{db, ledger, router, telemetry};
use std::time::Instant;

#[cfg(test)]
pub fn health_badge(healthy_accounts: usize, error_count: usize) -> &'static str {
    if healthy_accounts == 0 || error_count >= 5 {
        "CRIT"
    } else if error_count > 0 {
        "WARN"
    } else {
        "OK"
    }
}

pub fn render_statusline() -> String {
    let start = Instant::now();

    let health = router::health_summary();
    let healthy_count = health
        .get("healthy")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    let total_accounts = health.get("total").and_then(|v| v.as_u64()).unwrap_or(0) as usize;

    let ledger_count = db::open_db()
        .and_then(|conn| ledger::list_tasks(&conn, None))
        .ok()
        .and_then(|v| v.get("count").and_then(|c| c.as_u64()))
        .unwrap_or(0);

    let telem = telemetry::summary();
    let events = telem
        .get("total_events")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);

    let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;

    format!(
        "sb-engine v{} | pool {}/{} | ledger {} | events {} ({:.1}ms)",
        env!("CARGO_PKG_VERSION"),
        healthy_count,
        total_accounts,
        ledger_count,
        events,
        elapsed_ms
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn health_badge_classifies_ok_warn_crit() {
        assert_eq!(health_badge(3, 0), "OK");
        assert_eq!(health_badge(3, 2), "WARN");
        assert_eq!(health_badge(0, 0), "CRIT");
        assert_eq!(health_badge(3, 5), "CRIT");
    }

    #[test]
    fn render_statusline_formats_expected_segments() {
        let line = render_statusline();
        assert!(line.starts_with(&format!("sb-engine v{}", env!("CARGO_PKG_VERSION"))));
        assert!(line.contains(" | pool "));
        assert!(line.contains(" | ledger "));
        assert!(line.contains(" | events "));
        assert!(line.ends_with("ms)"));
    }
}
