//! Isolated concurrency stress tests and failure-mode tests for activation locking and compaction.

use super::store::{
    lock_path_for, record_best_effort, record_failure_count, record_to_path_with_timeout,
};
use super::summary::summarize_path_with_timeout;
use super::tests::{cleanup_temp_evidence, count_tmp_files, temp_evidence_path};
use super::*;
use std::collections::BTreeSet;
use std::fs::{self, OpenOptions};
use std::io;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Barrier};
use std::thread;
use std::time::{Duration, Instant};

#[test]
fn concurrent_append_preserves_all_provider_records_under_compaction_threshold() {
    let path = temp_evidence_path("concurrent_all");
    let workers = 8usize;
    let per_worker = 40usize;
    let total = workers * per_worker;
    let barrier = Arc::new(Barrier::new(workers));
    let mut handles = Vec::with_capacity(workers);

    for w in 0..workers {
        let p = path.clone();
        let b = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            b.wait();
            let provider = EXPECTED_PROVIDERS[w % EXPECTED_PROVIDERS.len()];
            for i in 0..per_worker {
                let rec = ActivationRecord {
                    ts: 1_700_200_000 + (w * 1000 + i) as u64,
                    event: HookEvent::PreToolUse,
                    provider,
                    result: ActivationResult::Allow,
                    elapsed_us: (w * 1000 + i) as u64,
                    session_hash: anonymize_session_id(provider, Some(&format!("w{w}-{i}"))),
                    loop_breaker_error: None,
                };
                record_to_path(&p, &rec, total, 256 * 1024).expect("locked write must succeed");
            }
        }));
    }

    for h in handles {
        h.join().expect("worker thread panicked");
    }

    let raw = fs::read_to_string(&path).expect("evidence readable");
    let parsed: Vec<ActivationRecord> = raw
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).expect("valid jsonl line"))
        .collect();
    assert_eq!(parsed.len(), total, "zero concurrent records may be lost");

    let observed_ids: BTreeSet<u64> = parsed.iter().map(|r| r.elapsed_us).collect();
    assert_eq!(
        observed_ids.len(),
        total,
        "every unique record must survive"
    );
    assert_eq!(count_tmp_files(&path), 0, "no temp files left behind");

    let sum = summarize_path(&path);
    assert_eq!(sum["telemetry_status"], "available");
    assert_eq!(sum["observed_events"], total);
    assert_eq!(sum["malformed_lines"], 0);
    assert_eq!(
        sum["coverage"]["observed_providers"]
            .as_array()
            .unwrap()
            .len(),
        EXPECTED_PROVIDERS.len()
    );
    cleanup_temp_evidence(&path);
}

#[test]
fn concurrent_forced_compaction_stress_preserves_recent_events_and_clean_reads() {
    let path = temp_evidence_path("stress_compact");
    let workers = 8usize;
    let per_worker = 30usize;
    let max_entries = 32usize;
    let max_bytes = 8192usize;

    let done = Arc::new(AtomicBool::new(false));
    let reader_path = path.clone();
    let reader_done = Arc::clone(&done);
    let reader = thread::spawn(move || {
        let mut available_snapshots = 0usize;
        while !reader_done.load(Ordering::Relaxed) {
            let sum = summarize_path(&reader_path);
            let status = sum["telemetry_status"].as_str().unwrap_or("");
            match status {
                "empty" => {
                    assert_eq!(sum["malformed_lines"], 0, "reader saw torn line: {sum}");
                }
                "available" => {
                    assert_eq!(sum["malformed_lines"], 0, "reader saw torn line: {sum}");
                    available_snapshots += 1;
                }
                "unavailable" => {
                    assert_eq!(
                        sum["telemetry_error"], "lock_timed_out",
                        "unexpected unavailable error during contention: {sum}"
                    );
                    let gaps = sum["gaps"].as_array().expect("gaps array");
                    assert!(!gaps.iter().any(|g| g == "no_activation_evidence_recorded"));
                }
                other => panic!("unexpected telemetry_status {other}: {sum}"),
            }
            thread::sleep(Duration::from_millis(2));
        }
        available_snapshots
    });

    // Phase 1: heavy concurrent writes forcing compaction on every worker.
    let barrier = Arc::new(Barrier::new(workers));
    let mut handles = Vec::with_capacity(workers);
    for w in 0..workers {
        let p = path.clone();
        let b = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            b.wait();
            let provider = EXPECTED_PROVIDERS[w % EXPECTED_PROVIDERS.len()];
            for i in 0..per_worker {
                let rec = ActivationRecord {
                    ts: 1_700_300_000 + (w * 1000 + i) as u64,
                    event: CORE_EVENTS[i % CORE_EVENTS.len()],
                    provider,
                    result: ActivationResult::Allow,
                    elapsed_us: (w * 1000 + i) as u64,
                    session_hash: anonymize_session_id(provider, Some(&format!("p1-{w}"))),
                    loop_breaker_error: None,
                };
                record_to_path(&p, &rec, max_entries, max_bytes)
                    .expect("compacting write must succeed");
            }
        }));
    }
    for h in handles {
        h.join().expect("phase 1 worker panicked");
    }

    // Phase 2: concurrent recent-event wave (<= max_entries) must all survive forced compaction.
    let recent_workers = 4usize;
    let recent_per_worker = 4usize;
    let recent_barrier = Arc::new(Barrier::new(recent_workers));
    let mut expected_recent = BTreeSet::new();
    let mut recent_handles = Vec::with_capacity(recent_workers);
    for w in 0..recent_workers {
        for i in 0..recent_per_worker {
            expected_recent.insert(900_000 + (w * 100 + i) as u64);
        }
        let p = path.clone();
        let b = Arc::clone(&recent_barrier);
        recent_handles.push(thread::spawn(move || {
            b.wait();
            let provider = EXPECTED_PROVIDERS[w % EXPECTED_PROVIDERS.len()];
            for i in 0..recent_per_worker {
                let tag = 900_000 + (w * 100 + i) as u64;
                let rec = ActivationRecord {
                    ts: 1_700_900_000 + tag,
                    event: HookEvent::Stop,
                    provider,
                    result: ActivationResult::Allow,
                    elapsed_us: tag,
                    session_hash: anonymize_session_id(provider, Some(&format!("recent-{w}"))),
                    loop_breaker_error: None,
                };
                record_to_path(&p, &rec, max_entries, max_bytes)
                    .expect("recent wave write must succeed");
            }
        }));
    }
    for h in recent_handles {
        h.join().expect("phase 2 worker panicked");
    }

    done.store(true, Ordering::Relaxed);
    let available_snapshots = reader.join().expect("reader thread panicked");
    assert!(
        available_snapshots > 0,
        "concurrent reader should capture at least one consistent available snapshot"
    );

    let raw = fs::read_to_string(&path).expect("evidence readable");
    let parsed: Vec<ActivationRecord> = raw
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).expect("valid jsonl"))
        .collect();
    assert_eq!(
        parsed.len(),
        max_entries,
        "compacted file must stay bounded"
    );
    assert!(
        fs::metadata(&path).expect("meta").len() <= max_bytes as u64,
        "compacted bytes must stay bounded"
    );
    assert_eq!(count_tmp_files(&path), 0, "no orphan temp files");

    let retained_tags: BTreeSet<u64> = parsed.iter().map(|r| r.elapsed_us).collect();
    for tag in expected_recent {
        assert!(
            retained_tags.contains(&tag),
            "recent event {tag} lost during forced compaction"
        );
    }

    let sum = summarize_path(&path);
    assert_eq!(sum["telemetry_status"], "available");
    assert_eq!(sum["malformed_lines"], 0);
    assert_eq!(sum["observed_events"], max_entries);
    cleanup_temp_evidence(&path);
}

#[test]
fn concurrent_byte_bounded_compaction_never_exceeds_limit_or_corrupts_jsonl() {
    let path = temp_evidence_path("stress_bytes");
    let workers = 6usize;
    let per_worker = 20usize;
    let max_bytes = 640usize;
    let barrier = Arc::new(Barrier::new(workers));
    let mut handles = Vec::with_capacity(workers);

    for w in 0..workers {
        let p = path.clone();
        let b = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            b.wait();
            let provider = EXPECTED_PROVIDERS[w % EXPECTED_PROVIDERS.len()];
            for i in 0..per_worker {
                let rec = ActivationRecord {
                    ts: 1_700_600_000 + (w * 100 + i) as u64,
                    event: HookEvent::PostToolUse,
                    provider,
                    result: ActivationResult::Allow,
                    elapsed_us: (w * 100 + i) as u64,
                    session_hash: anonymize_session_id(provider, Some(&format!("b-{w}-{i}"))),
                    loop_breaker_error: None,
                };
                record_to_path(&p, &rec, 500, max_bytes)
                    .expect("byte-bounded concurrent write must succeed");
            }
        }));
    }
    for h in handles {
        h.join().expect("byte stress worker panicked");
    }

    let meta_len = fs::metadata(&path).expect("meta").len();
    assert!(
        meta_len <= max_bytes as u64,
        "file length {meta_len} exceeded byte bound {max_bytes}"
    );
    assert_eq!(count_tmp_files(&path), 0);
    let sum = summarize_path(&path);
    assert_eq!(sum["telemetry_status"], "available");
    assert_eq!(sum["malformed_lines"], 0);
    assert!(sum["observed_events"].as_u64().unwrap() >= 1);
    cleanup_temp_evidence(&path);
}

#[test]
fn lock_contention_is_bounded_and_distinguishes_unavailable_from_empty() {
    let path = temp_evidence_path("lock_timeout");
    let seed = ActivationRecord::new(
        HookEvent::SessionStart,
        Provider::Claude,
        ActivationResult::Allow,
        15,
        Some("seed-1"),
    );
    record_to_path(&path, &seed, MAX_EVIDENCE_ENTRIES, MAX_EVIDENCE_BYTES)
        .expect("initial seed write");

    let lock_file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(lock_path_for(&path))
        .expect("open existing lock file");
    lock_file.lock().expect("hold exclusive lock");

    let timeout = Duration::from_millis(60);
    let started = Instant::now();
    let err = record_to_path_with_timeout(
        &path,
        &seed,
        MAX_EVIDENCE_ENTRIES,
        MAX_EVIDENCE_BYTES,
        timeout,
    )
    .expect_err("write must fail when lock is held");
    assert_eq!(err.kind(), io::ErrorKind::TimedOut);
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "contention wait must remain bounded"
    );

    let sum = summarize_path_with_timeout(&path, timeout);
    assert_eq!(sum["telemetry_status"], "unavailable");
    assert_eq!(sum["telemetry_error"], "lock_timed_out");
    let gaps = sum["gaps"].as_array().expect("gaps array");
    assert!(gaps
        .iter()
        .any(|g| g == "telemetry_unavailable:lock_timed_out"));
    assert!(!gaps.iter().any(|g| g == "no_activation_evidence_recorded"));

    lock_file.unlock().expect("release exclusive lock");
    drop(lock_file);

    let recovered = summarize_path(&path);
    assert_eq!(recovered["telemetry_status"], "available");
    assert!(recovered["telemetry_error"].is_null());
    assert_eq!(recovered["observed_events"], 1);
    cleanup_temp_evidence(&path);
}

#[test]
fn summary_distinguishes_empty_missing_and_unreadable_paths_and_reports_write_failures() {
    // 1. Missing file -> empty, evidence_exists = false
    let missing = temp_evidence_path("dist_missing");
    let s_missing = summarize_path(&missing);
    assert_eq!(s_missing["telemetry_status"], "empty");
    assert!(s_missing["telemetry_error"].is_null());
    assert_eq!(s_missing["evidence_exists"], false);

    // 2. Existing 0-byte file -> empty, evidence_exists = true
    let empty_file = temp_evidence_path("dist_empty_file");
    fs::create_dir_all(empty_file.parent().unwrap()).expect("parent dir");
    fs::write(&empty_file, b"").expect("create empty file");
    let s_empty = summarize_path(&empty_file);
    assert_eq!(s_empty["telemetry_status"], "empty");
    assert!(s_empty["telemetry_error"].is_null());
    assert_eq!(s_empty["evidence_exists"], true);
    assert_eq!(s_empty["observed_events"], 0);
    assert!(s_empty["gaps"]
        .as_array()
        .unwrap()
        .iter()
        .any(|g| g == "no_activation_evidence_recorded"));
    cleanup_temp_evidence(&empty_file);

    // 3. Unreadable target (directory at evidence path) -> unavailable, never empty
    let dir_target = temp_evidence_path("dist_dir");
    fs::create_dir_all(&dir_target).expect("create dir at evidence path");
    let s_unavail = summarize_path(&dir_target);
    assert_eq!(s_unavail["telemetry_status"], "unavailable");
    assert!(s_unavail["telemetry_error"].is_string());
    let gaps = s_unavail["gaps"].as_array().unwrap();
    assert!(gaps.iter().any(|g| g
        .as_str()
        .is_some_and(|s| s.starts_with("telemetry_unavailable:"))));
    assert!(!gaps.iter().any(|g| g == "no_activation_evidence_recorded"));

    // 4. Unusable lock path (directory at .lock) -> unavailable on read and error on write
    let bad_lock_target = temp_evidence_path("dist_bad_lock");
    fs::create_dir_all(lock_path_for(&bad_lock_target)).expect("create dir at lock path");
    let s_bad_lock = summarize_path(&bad_lock_target);
    assert_eq!(s_bad_lock["telemetry_status"], "unavailable");
    assert!(s_bad_lock["telemetry_error"]
        .as_str()
        .is_some_and(|s| s.starts_with("lock_")));
    assert!(!s_bad_lock["gaps"]
        .as_array()
        .unwrap()
        .iter()
        .any(|g| g == "no_activation_evidence_recorded"));

    // 5. Best-effort hook writer reports failure without panicking or breaking hooks.
    let before = record_failure_count();
    let rec = ActivationRecord::new(
        HookEvent::PreToolUse,
        Provider::Antigravity,
        ActivationResult::Allow,
        42,
        Some("hook-fail-safe"),
    );
    let err_kind = record_best_effort(&dir_target, &rec, MAX_EVIDENCE_ENTRIES, MAX_EVIDENCE_BYTES);
    assert!(err_kind.is_some(), "failure must be reported");
    assert!(record_failure_count() > before);
}

#[cfg(windows)]
#[test]
fn compaction_rename_failure_never_truncates_existing_records_or_leaks_temp_files() {
    use std::os::windows::fs::OpenOptionsExt;

    let path = temp_evidence_path("no_truncate");
    for i in 0..3u64 {
        let rec = ActivationRecord {
            ts: 1_700_500_000 + i,
            event: HookEvent::PreToolUse,
            provider: Provider::Gemini,
            result: ActivationResult::Allow,
            elapsed_us: 10 + i,
            session_hash: anonymize_session_id(Provider::Gemini, Some("keep-me")),
            loop_breaker_error: None,
        };
        record_to_path(&path, &rec, 10, 4096).expect("seed write");
    }

    // Open without FILE_SHARE_DELETE (0x4): append still works, atomic rename fails with sharing violation.
    let blocker = OpenOptions::new()
        .read(true)
        .share_mode(0x1 | 0x2)
        .open(&path)
        .expect("open non-delete-shared handle");

    let trigger = ActivationRecord {
        ts: 1_700_500_099,
        event: HookEvent::Stop,
        provider: Provider::Gemini,
        result: ActivationResult::Allow,
        elapsed_us: 99,
        session_hash: anonymize_session_id(Provider::Gemini, Some("keep-me")),
        loop_breaker_error: None,
    };
    let err = record_to_path(&path, &trigger, 2, 4096)
        .expect_err("compaction rename must fail cleanly instead of truncating");
    assert!(
        matches!(
            err.kind(),
            io::ErrorKind::PermissionDenied | io::ErrorKind::Other
        ),
        "unexpected error kind: {:?}",
        err.kind()
    );
    drop(blocker);

    // Original 3 records + newly appended trigger record must all remain intact (no truncation!).
    let raw = fs::read_to_string(&path).expect("evidence still readable");
    let lines: Vec<ActivationRecord> = raw
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).expect("valid jsonl"))
        .collect();
    assert_eq!(
        lines.len(),
        4,
        "existing + appended records must stay intact"
    );
    assert_eq!(lines[0].ts, 1_700_500_000);
    assert_eq!(lines[3].ts, 1_700_500_099);
    assert_eq!(
        count_tmp_files(&path),
        0,
        "temp file must be cleaned up on failure"
    );
    cleanup_temp_evidence(&path);
}

const CRASH_CHILD: u64 = u64::MAX;

fn process_dir(root: &std::path::Path) -> std::path::PathBuf {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    loop {
        let attempt = NEXT.fetch_add(1, Ordering::Relaxed);
        let dir = root.join(format!("sb-process-{}-{attempt}", std::process::id()));
        match fs::create_dir(&dir) {
            Ok(()) => return dir,
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => panic!("cannot create {}: {err}", dir.display()),
        }
    }
}

#[test]
fn process_skips_stale_release_and_records() {
    let root = process_dir(&std::env::temp_dir());
    let stale = process_dir(&root);
    fs::write(stale.join("events.release"), b"go").unwrap();
    fs::write(stale.join("events.jsonl"), b"old record").unwrap();
    let fresh = process_dir(&root);
    assert_ne!(fresh, stale);
    assert_eq!(fs::read_dir(&fresh).unwrap().count(), 0);
    fs::remove_dir(fresh).unwrap();
    assert_eq!(fs::read(stale.join("events.release")).unwrap(), b"go");
    assert_eq!(fs::read(stale.join("events.jsonl")).unwrap(), b"old record");
    fs::remove_dir_all(root).unwrap();
}

fn spawn_writer(dir: &std::path::Path, id: u64) -> std::process::Child {
    std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "activation::stress_tests::process_writer"])
        .env("SB_ACT_TEST_CHILD", id.to_string())
        .env("TMP", dir)
        .env("TEMP", dir)
        .env("TMPDIR", dir)
        .spawn()
        .unwrap()
}

#[test]
fn process_recovers_lock_after_abrupt_exit() {
    let dir = process_dir(&std::env::temp_dir());
    let path = dir.join("events.jsonl");
    let mut dir = ProcessDir::new(dir);
    let mut handles = Vec::new();
    let mut writers = Writers::new(&mut dir, &mut handles);
    writers.spawn(CRASH_CHILD);
    let status = writers.handles[0].wait().unwrap();
    drop(writers);

    let lock = fs::File::open(lock_path_for(&path)).unwrap();
    let recovered = lock.try_lock();
    drop(lock);
    drop(dir);
    assert_eq!(status.code(), Some(73));
    recovered.unwrap();
}

#[test]
fn process_writer() {
    let Some(id) = std::env::var_os("SB_ACT_TEST_CHILD") else {
        return;
    };
    let id = id.to_str().unwrap().parse::<u64>().unwrap();
    let path = std::env::temp_dir().join("events.jsonl");
    if id == CRASH_CHILD {
        let owner = fs::File::create(lock_path_for(&path)).unwrap();
        owner.lock().unwrap();
        std::process::exit(73);
    }
    if id == 5 {
        thread::sleep(Duration::from_millis(2300));
    }
    let provider = EXPECTED_PROVIDERS[0];
    let mut record = ActivationRecord {
        ts: 1_700_200_000,
        event: HookEvent::PreToolUse,
        provider,
        result: ActivationResult::Allow,
        elapsed_us: id,
        session_hash: anonymize_session_id(provider, Some("process")),
        loop_breaker_error: None,
    };
    let err = record_to_path_with_timeout(&path, &record, 512, 131072, Duration::from_millis(30))
        .unwrap_err();
    assert_eq!(err.kind(), io::ErrorKind::TimedOut);
    fs::write(path.with_extension(id.to_string()), b"blocked").unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while !path.with_extension("release").exists() {
        assert!(Instant::now() < deadline, "parent never released writers");
        thread::sleep(Duration::from_millis(2));
    }
    for i in 0..64 {
        record.elapsed_us = id * 64 + i;
        record_to_path(&path, &record, 512, 131072).unwrap();
    }
}

struct ProcessDir {
    path: std::path::PathBuf,
    reaped: bool,
}

impl ProcessDir {
    fn new(path: std::path::PathBuf) -> Self {
        Self { path, reaped: true }
    }
}

impl Drop for ProcessDir {
    fn drop(&mut self) {
        if !self.reaped {
            eprintln!(
                "preserving {}: writer exit unconfirmed",
                self.path.display()
            );
            return;
        }
        if let Err(err) = fs::remove_dir_all(&self.path) {
            cleanup_failure(format!("cannot remove {}: {err}", self.path.display()));
        }
    }
}

fn cleanup_failure(message: String) {
    if !thread::panicking() {
        panic!("{message}");
    }
    eprintln!("{message}");
}

use std::process::{Child, ExitStatus};

struct Writers<'a> {
    handles: &'a mut Vec<Child>,
    dir: &'a mut ProcessDir,
    try_wait: fn(&mut Child) -> io::Result<Option<ExitStatus>>,
    wait: fn(&mut Child) -> io::Result<ExitStatus>,
}

impl<'a> Writers<'a> {
    fn new(dir: &'a mut ProcessDir, handles: &'a mut Vec<Child>) -> Self {
        dir.reaped = false;
        Self {
            handles,
            dir,
            try_wait: Child::try_wait,
            wait: Child::wait,
        }
    }

    fn spawn(&mut self, id: u64) {
        self.handles.push(spawn_writer(&self.dir.path, id));
    }
}

impl Drop for Writers<'_> {
    fn drop(&mut self) {
        let mut failures = Vec::new();
        let mut reaped = true;
        for child in &mut *self.handles {
            match (self.try_wait)(child) {
                Ok(Some(_)) => continue,
                Ok(None) => {}
                Err(err) => failures.push(format!("cannot poll writer {}: {err}", child.id())),
            }
            if let Err(err) = child.kill() {
                failures.push(format!("cannot stop writer {}: {err}", child.id()));
            }
            if let Err(err) = (self.wait)(child) {
                reaped = false;
                failures.push(format!("cannot reap writer {}: {err}", child.id()));
            }
        }
        self.dir.reaped = reaped;
        if !failures.is_empty() {
            cleanup_failure(failures.join(", "));
        }
    }
}

#[test]
fn process_reports_poll_error_and_reaps_all_writers() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    static REAPED: AtomicUsize = AtomicUsize::new(0);
    let path = process_dir(&std::env::temp_dir());
    let mut handles = Vec::new();
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let mut dir = ProcessDir::new(path.clone());
        let mut writers = Writers::new(&mut dir, &mut handles);
        writers.spawn(5);
        writers.spawn(5);
        writers.try_wait = |_| Err(io::Error::other("injected poll failure"));
        writers.wait = |child| {
            let status = child.wait()?;
            REAPED.fetch_add(1, Ordering::Relaxed);
            Ok(status)
        };
    }));
    let message = result.unwrap_err().downcast::<String>().unwrap();
    assert_eq!(handles.len(), 2);
    for child in &handles {
        assert!(message.contains(&format!(
            "cannot poll writer {}: injected poll failure",
            child.id()
        )));
    }
    assert_eq!(REAPED.load(Ordering::Relaxed), 2);
    assert!(!path.exists());
}

#[test]
fn process_preserves_directory_on_wait_error() {
    let path = process_dir(&std::env::temp_dir());
    let mut handles = Vec::new();
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let mut dir = ProcessDir::new(path.clone());
        let mut writers = Writers::new(&mut dir, &mut handles);
        writers.spawn(5);
        writers.spawn(5);
        writers.wait = |_| Err(io::Error::other("injected wait failure"));
    }));
    for child in &mut handles {
        let status = child.wait().unwrap();
        assert!(!status.success());
    }
    let message = result.unwrap_err().downcast::<String>().unwrap();
    assert_eq!(message.matches("injected wait failure").count(), 2);
    assert!(path.is_dir(), "removed before confirmed reap");
    fs::remove_dir_all(path).unwrap();
}

#[test]
fn process_reaps_partial_group_on_early_exit() {
    for unwind in [false, true] {
        let dir = process_dir(&std::env::temp_dir());
        let mut children = Vec::new();
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let mut guarded = ProcessDir::new(dir.clone());
            let mut writers = Writers::new(&mut guarded, &mut children);
            for _ in 0..2 {
                writers.spawn(5);
            }
            assert!(!unwind, "forced early exit");
            fs::write(&dir, b"go")
        }));
        let stopped = children
            .iter_mut()
            .all(|child| child.try_wait().unwrap().is_some());
        for child in &mut children {
            if child.try_wait().unwrap().is_none() {
                child.kill().unwrap();
            }
            child.wait().unwrap();
        }
        assert!(!dir.exists());
        assert_eq!(result.is_err(), unwind);
        assert!(result.map_or(unwind, |release| release.is_err()));
        assert!(stopped, "writer survived early exit");
    }
}

#[test]
fn process_contention_preserves_unique_records() {
    let mut dir = ProcessDir::new(process_dir(&std::env::temp_dir()));
    let path = dir.path.join("events.jsonl");
    let owner = fs::File::create(lock_path_for(&path)).unwrap();
    owner.lock().unwrap();
    let mut handles = Vec::with_capacity(6);
    let mut children = Writers::new(&mut dir, &mut handles);
    for id in 0..6 {
        children.spawn(id);
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline
        && !(0..6).all(|id| path.with_extension(id.to_string()).exists())
    {
        thread::sleep(Duration::from_millis(2));
    }
    let ready = (0..6).all(|id| path.with_extension(id.to_string()).exists());
    drop(owner);
    fs::write(path.with_extension("release"), b"go").unwrap();
    let statuses: Vec<_> = children
        .handles
        .iter_mut()
        .map(|child| child.wait().unwrap())
        .collect();
    let raw = fs::read_to_string(&path);
    let tmp_count = count_tmp_files(&path);
    drop(children);
    drop(dir);
    assert!(statuses.iter().all(|status| status.success()));
    assert!(ready, "children missed the startup deadline");
    let raw = raw.unwrap();
    let ids: BTreeSet<_> = raw
        .lines()
        .map(|line| {
            serde_json::from_str::<ActivationRecord>(line)
                .unwrap()
                .elapsed_us
        })
        .collect();
    assert_eq!(raw.lines().count(), 384);
    assert_eq!(ids, (0..384).collect());
    assert_eq!(tmp_count, 0);
    eprintln!("processes=6 blocked=6 unique_records=384");
}
