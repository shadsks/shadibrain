//! Strictly read-only activation coverage summary distinguishing available, empty, and unavailable telemetry.

use super::store::{
    evidence_path, lock_path_for, sanitize_io_error_code, trim_ascii_line, FileLockGuard,
    MAX_EVIDENCE_BYTES, MAX_EVIDENCE_ENTRIES, READ_LOCK_TIMEOUT,
};
use super::types::{ActivationRecord, Provider, CORE_EVENTS, EXPECTED_PROVIDERS};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::Path;
use std::time::Duration;

/// Maximum bytes read when generating a read-only summary (defends against corrupted giant files).
const MAX_SUMMARY_READ_BYTES: u64 = (MAX_EVIDENCE_BYTES as u64) * 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TelemetryStatus {
    Available,
    Empty,
    Unavailable,
}

impl TelemetryStatus {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Available => "available",
            Self::Empty => "empty",
            Self::Unavailable => "unavailable",
        }
    }
}

enum ReadOutcome {
    Missing,
    Loaded {
        bytes: u64,
        content: Vec<u8>,
        truncated_on_read: bool,
    },
    Unavailable {
        evidence_exists: bool,
        evidence_bytes: u64,
        error: String,
    },
}

#[derive(Default)]
struct ProviderAccum {
    total_events: usize,
    total_elapsed_us: u128,
    first_ts: Option<u64>,
    last_ts: Option<u64>,
    sessions: BTreeSet<String>,
    events: BTreeMap<&'static str, usize>,
    results: BTreeMap<&'static str, usize>,
}

impl ProviderAccum {
    fn missing_core_events(&self) -> Vec<&'static str> {
        CORE_EVENTS
            .iter()
            .map(|ev| ev.as_str())
            .filter(|name| !self.events.contains_key(name))
            .collect()
    }

    fn ingest(&mut self, rec: &ActivationRecord) {
        self.total_events += 1;
        self.total_elapsed_us += u128::from(rec.elapsed_us);
        self.first_ts = Some(self.first_ts.map_or(rec.ts, |cur| cur.min(rec.ts)));
        self.last_ts = Some(self.last_ts.map_or(rec.ts, |cur| cur.max(rec.ts)));
        if let Some(ref sh) = rec.session_hash {
            self.sessions.insert(sh.clone());
        }
        *self.events.entry(rec.event.as_str()).or_insert(0) += 1;
        *self.results.entry(rec.result.as_str()).or_insert(0) += 1;
    }

    fn to_json(&self, provider: Provider) -> Value {
        let missing_events: Vec<&'static str> = if provider == Provider::Unknown {
            Vec::new()
        } else {
            self.missing_core_events()
        };
        let avg_elapsed_us = if self.total_events > 0 {
            (self.total_elapsed_us / (self.total_events as u128)) as u64
        } else {
            0
        };
        json!({
            "total_events": self.total_events,
            "unique_sessions": self.sessions.len(),
            "events": self.events,
            "results": self.results,
            "avg_elapsed_us": avg_elapsed_us,
            "first_ts": self.first_ts,
            "last_ts": self.last_ts,
            "missing_events": missing_events,
        })
    }
}

struct SummaryReport {
    status: TelemetryStatus,
    telemetry_error: Option<String>,
    evidence_exists: bool,
    evidence_bytes: u64,
    observed_events: usize,
    malformed_lines: usize,
    unique_sessions: usize,
    unknown_provider_events: usize,
    loop_breaker_errors: BTreeMap<&'static str, usize>,
    by_provider: BTreeMap<Provider, ProviderAccum>,
    observed_providers: Vec<&'static str>,
    missing_providers: Vec<&'static str>,
    gaps: Vec<String>,
}

impl SummaryReport {
    fn into_json(self) -> Value {
        let expected_providers: Vec<&'static str> =
            EXPECTED_PROVIDERS.iter().map(|p| p.as_str()).collect();
        let mut providers_json = Map::new();
        for (prov, acc) in &self.by_provider {
            providers_json.insert(prov.as_str().to_string(), acc.to_json(*prov));
        }

        json!({
            "engine": "sb-engine",
            "read_only": true,
            "telemetry_status": self.status.as_str(),
            "telemetry_error": self.telemetry_error,
            "evidence_exists": self.evidence_exists,
            "evidence_bytes": self.evidence_bytes,
            "bounded_limits": {
                "max_entries": MAX_EVIDENCE_ENTRIES,
                "max_bytes": MAX_EVIDENCE_BYTES,
            },
            "observed_events": self.observed_events,
            "malformed_lines": self.malformed_lines,
            "unique_sessions": self.unique_sessions,
            "unknown_provider_events": self.unknown_provider_events,
            "loop_breaker_errors": self.loop_breaker_errors,
            "providers": Value::Object(providers_json),
            "coverage": {
                "expected_providers": expected_providers,
                "observed_providers": self.observed_providers,
                "missing_providers": self.missing_providers,
            },
            "gaps": self.gaps,
        })
    }
}

fn read_evidence_snapshot(path: &Path, lock_timeout: Duration) -> ReadOutcome {
    let lock_path = lock_path_for(path);
    let _lock = match FileLockGuard::acquire_shared_if_present(&lock_path, lock_timeout) {
        Ok(guard) => guard,
        Err(err) => {
            return ReadOutcome::Unavailable {
                evidence_exists: false,
                evidence_bytes: 0,
                error: format!("lock_{}", sanitize_io_error_code(&err)),
            };
        }
    };

    let mut file = match File::open(path) {
        Ok(f) => f,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return ReadOutcome::Missing,
        Err(err) => {
            return ReadOutcome::Unavailable {
                evidence_exists: false,
                evidence_bytes: 0,
                error: format!("open_{}", sanitize_io_error_code(&err)),
            };
        }
    };

    let meta = match file.metadata() {
        Ok(m) => m,
        Err(err) => {
            return ReadOutcome::Unavailable {
                evidence_exists: true,
                evidence_bytes: 0,
                error: format!("metadata_{}", sanitize_io_error_code(&err)),
            };
        }
    };
    if meta.is_dir() {
        return ReadOutcome::Unavailable {
            evidence_exists: false,
            evidence_bytes: 0,
            error: "open_is_a_directory".to_string(),
        };
    }

    let evidence_bytes = meta.len();
    let truncated_on_read = evidence_bytes > MAX_SUMMARY_READ_BYTES;
    if truncated_on_read {
        if let Err(err) = file.seek(SeekFrom::Start(evidence_bytes - MAX_SUMMARY_READ_BYTES)) {
            return ReadOutcome::Unavailable {
                evidence_exists: true,
                evidence_bytes,
                error: format!("read_{}", sanitize_io_error_code(&err)),
            };
        }
    }

    let mut content = Vec::new();
    if let Err(err) = file.take(MAX_SUMMARY_READ_BYTES).read_to_end(&mut content) {
        return ReadOutcome::Unavailable {
            evidence_exists: true,
            evidence_bytes,
            error: format!("read_{}", sanitize_io_error_code(&err)),
        };
    }
    if truncated_on_read {
        if let Some(pos) = content.iter().position(|&b| b == b'\n') {
            content.drain(..=pos);
        }
    }

    ReadOutcome::Loaded {
        bytes: evidence_bytes,
        content,
        truncated_on_read,
    }
}

struct GapInputs<'a> {
    evidence_exists: bool,
    observed_events: usize,
    missing_providers: &'a [&'static str],
    by_provider: &'a BTreeMap<Provider, ProviderAccum>,
    unknown_provider_events: usize,
    malformed_lines: usize,
    truncated_on_read: bool,
    loop_breaker_errors: &'a BTreeMap<&'static str, usize>,
}

fn collect_gaps(inputs: &GapInputs<'_>) -> Vec<String> {
    let mut gaps = Vec::new();
    if !inputs.evidence_exists || inputs.observed_events == 0 {
        gaps.push("no_activation_evidence_recorded".to_string());
    }
    for p in inputs.missing_providers {
        gaps.push(format!("provider_unobserved:{p}"));
    }
    for p in EXPECTED_PROVIDERS {
        if let Some(acc) = inputs.by_provider.get(&p) {
            let missing: Vec<&'static str> = acc.missing_core_events();
            if !missing.is_empty() {
                gaps.push(format!(
                    "provider_missing_events:{}:{}",
                    p.as_str(),
                    missing.join(",")
                ));
            }
        }
    }
    if inputs.unknown_provider_events > 0 {
        gaps.push(format!(
            "unknown_provider_events_observed:{}",
            inputs.unknown_provider_events
        ));
    }
    if inputs.malformed_lines > 0 {
        gaps.push(format!(
            "malformed_evidence_lines:{}",
            inputs.malformed_lines
        ));
    }
    if inputs.truncated_on_read {
        gaps.push("evidence_truncated_on_read".to_string());
    }
    for (code, count) in inputs.loop_breaker_errors {
        gaps.push(format!("loop_breaker_error:{code}:{count}"));
    }
    gaps
}

/// Returns a strictly read-only summary of observed provider activation coverage and gaps.
#[must_use]
pub fn summarize_default() -> Value {
    summarize_path(&evidence_path())
}

/// Reads `path` without creating or modifying any file and summarizes observed coverage and gaps.
#[must_use]
pub fn summarize_path(path: &Path) -> Value {
    summarize_path_with_timeout(path, READ_LOCK_TIMEOUT)
}

pub(super) fn summarize_path_with_timeout(path: &Path, lock_timeout: Duration) -> Value {
    let expected_providers: Vec<&'static str> =
        EXPECTED_PROVIDERS.iter().map(|p| p.as_str()).collect();

    let (evidence_exists, evidence_bytes, content, truncated_on_read) =
        match read_evidence_snapshot(path, lock_timeout) {
            ReadOutcome::Missing => (false, 0, Vec::new(), false),
            ReadOutcome::Loaded {
                bytes,
                content,
                truncated_on_read,
            } => (true, bytes, content, truncated_on_read),
            ReadOutcome::Unavailable {
                evidence_exists,
                evidence_bytes,
                error,
            } => {
                let gaps = vec![format!("telemetry_unavailable:{error}")];
                return SummaryReport {
                    status: TelemetryStatus::Unavailable,
                    telemetry_error: Some(error),
                    evidence_exists,
                    evidence_bytes,
                    observed_events: 0,
                    malformed_lines: 0,
                    unique_sessions: 0,
                    unknown_provider_events: 0,
                    loop_breaker_errors: BTreeMap::new(),
                    by_provider: BTreeMap::new(),
                    observed_providers: Vec::new(),
                    missing_providers: expected_providers,
                    gaps,
                }
                .into_json();
            }
        };

    let mut by_provider: BTreeMap<Provider, ProviderAccum> = BTreeMap::new();
    let mut loop_breaker_errors: BTreeMap<&'static str, usize> = BTreeMap::new();
    let mut all_sessions: BTreeSet<(Provider, String)> = BTreeSet::new();
    let mut observed_events: usize = 0;
    let mut malformed_lines: usize = 0;

    for raw_line in content.split(|&b| b == b'\n') {
        let trimmed = trim_ascii_line(raw_line);
        if trimmed.is_empty() {
            continue;
        }
        match std::str::from_utf8(trimmed)
            .ok()
            .and_then(|s| serde_json::from_str::<ActivationRecord>(s).ok())
        {
            Some(rec) => {
                observed_events += 1;
                if let Some(ref sh) = rec.session_hash {
                    all_sessions.insert((rec.provider, sh.clone()));
                }
                if let Some(err) = rec.loop_breaker_error {
                    *loop_breaker_errors.entry(err.as_str()).or_insert(0) += 1;
                }
                by_provider.entry(rec.provider).or_default().ingest(&rec);
            }
            None => malformed_lines += 1,
        }
    }

    let (observed_providers, missing_providers): (Vec<&'static str>, Vec<&'static str>) =
        EXPECTED_PROVIDERS
            .iter()
            .map(|p| p.as_str())
            .partition(|name| by_provider.contains_key(&Provider::parse(name)));

    let unknown_provider_events = by_provider
        .get(&Provider::Unknown)
        .map_or(0, |a| a.total_events);
    let gaps = collect_gaps(&GapInputs {
        evidence_exists,
        observed_events,
        missing_providers: &missing_providers,
        by_provider: &by_provider,
        unknown_provider_events,
        malformed_lines,
        truncated_on_read,
        loop_breaker_errors: &loop_breaker_errors,
    });
    let status = if observed_events > 0 {
        TelemetryStatus::Available
    } else {
        TelemetryStatus::Empty
    };

    SummaryReport {
        status,
        telemetry_error: None,
        evidence_exists,
        evidence_bytes,
        observed_events,
        malformed_lines,
        unique_sessions: all_sessions.len(),
        unknown_provider_events,
        loop_breaker_errors,
        by_provider,
        observed_providers,
        missing_providers,
        gaps,
    }
    .into_json()
}
