//! OS-locked bounded JSONL evidence persistence with atomic non-destructive compaction.

use super::types::ActivationRecord;
use std::collections::{BTreeMap, VecDeque};
use std::env;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, TryLockError as MutexError, Weak};
use std::thread;
use std::time::{Duration, Instant};

/// Maximum number of JSONL records retained in the local activation evidence file.
pub const MAX_EVIDENCE_ENTRIES: usize = 512;

/// Maximum byte size retained in the local activation evidence file (128 KiB).
pub const MAX_EVIDENCE_BYTES: usize = 128 * 1024;

/// Conservative lower bound for a valid JSONL record; bounds O(1) append check before compaction.
const MIN_RECORD_BYTES: usize = 64;

/// Bounded wait budget for acquiring the exclusive sidecar OS lock across append and compaction.
pub(super) const WRITE_LOCK_TIMEOUT: Duration = Duration::from_secs(2);

/// Bounded wait budget for acquiring the shared sidecar OS lock during read-only summary.
pub(super) const READ_LOCK_TIMEOUT: Duration = Duration::from_secs(2);

const LOCK_SPIN_YIELDS: usize = 8;
const LOCK_POLL_INITIAL_MS: u64 = 1;
const LOCK_POLL_MAX_MS: u64 = 4;
const RENAME_MAX_ATTEMPTS: usize = 5;
const TMP_CREATE_ATTEMPTS: usize = 4;

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);
static RECORD_FAILURE_COUNT: AtomicU64 = AtomicU64::new(0);

/// Returns the sibling lock file path (`<evidence>.lock`) used for cross-process coordination.
pub(super) fn lock_path_for(path: &Path) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(".lock");
    PathBuf::from(os)
}

/// Maps an [`io::Error`] to a stable, secret-free diagnostic code without leaking paths or data.
pub(super) fn sanitize_io_error_code(err: &io::Error) -> &'static str {
    match err.kind() {
        io::ErrorKind::NotFound => "not_found",
        io::ErrorKind::PermissionDenied => "permission_denied",
        io::ErrorKind::TimedOut => "timed_out",
        io::ErrorKind::WouldBlock => "would_block",
        io::ErrorKind::AlreadyExists => "already_exists",
        io::ErrorKind::InvalidInput => "invalid_input",
        io::ErrorKind::InvalidData => "invalid_data",
        io::ErrorKind::Interrupted => "interrupted",
        io::ErrorKind::WriteZero => "write_zero",
        io::ErrorKind::UnexpectedEof => "unexpected_eof",
        io::ErrorKind::IsADirectory => "is_a_directory",
        io::ErrorKind::NotADirectory => "not_a_directory",
        _ => "io_error",
    }
}

// Only the head for each path competes for the OS lock. Weak tickets expire
// automatically on success, error or cancellation, without locking on drop.
type WriterQueue = Mutex<VecDeque<Weak<()>>>;
struct Registry {
    paths: BTreeMap<PathBuf, Weak<WriterQueue>>,
    sweep: VecDeque<PathBuf>,
}

static WRITERS: Mutex<Registry> = Mutex::new(Registry {
    paths: BTreeMap::new(),
    sweep: VecDeque::new(),
});

impl Registry {
    fn queue(&mut self, path: &Path) -> Arc<WriterQueue> {
        if let Some(queue) = self.paths.get(path).and_then(Weak::upgrade) {
            return queue;
        }
        // Inspect up to two keys per insertion so stale backlogs can shrink.
        for _ in 0..self.sweep.len().min(2) {
            let key = self.sweep.pop_front().unwrap();
            if self.paths[&key].strong_count() == 0 {
                self.paths.remove(&key);
            } else {
                self.sweep.push_back(key);
            }
        }
        let queue = Arc::new(WriterQueue::default());
        if self
            .paths
            .insert(path.to_owned(), Arc::downgrade(&queue))
            .is_none()
        {
            self.sweep.push_back(path.to_owned());
        }
        queue
    }
}
const WRITE_TIMEOUT_MSG: &str = "activation evidence write lock timed out";

#[cfg(test)]
thread_local! {
    static PROBES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static POLLS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn lock_before<T>(mutex: &Mutex<T>, deadline: Instant) -> io::Result<std::sync::MutexGuard<'_, T>> {
    loop {
        check_deadline(deadline, WRITE_TIMEOUT_MSG)?;
        match mutex.try_lock() {
            Ok(guard) => return Ok(guard),
            Err(MutexError::Poisoned(err)) => return Ok(err.into_inner()),
            Err(MutexError::WouldBlock) => wait_for_writer(deadline)?,
        }
    }
}

fn writer_queue(path: &Path, deadline: Instant) -> io::Result<Arc<WriterQueue>> {
    Ok(lock_before(&WRITERS, deadline)?.queue(path))
}

// Keep the queue alive with the permit. Each stale ticket is popped exactly once.
fn writer_ticket(path: &Path, deadline: Instant) -> io::Result<(Arc<()>, Arc<WriterQueue>)> {
    let queue = writer_queue(path, deadline)?;
    let ticket = Arc::new(());
    let weak = Arc::downgrade(&ticket);
    let mut pending = lock_before(&queue, deadline)?;
    pending.push_back(weak.clone());
    loop {
        #[cfg(test)]
        POLLS.set(POLLS.get() + 1);
        while let Some(head) = pending.front() {
            #[cfg(test)]
            PROBES.set(PROBES.get() + 1);
            if head.ptr_eq(&weak) {
                drop(pending);
                check_deadline(deadline, WRITE_TIMEOUT_MSG)?;
                return Ok((ticket, queue));
            }
            if head.strong_count() != 0 {
                break;
            }
            pending.pop_front();
            check_deadline(deadline, WRITE_TIMEOUT_MSG)?;
        }
        drop(pending);
        wait_for_writer(deadline)?;
        pending = lock_before(&queue, deadline)?;
    }
}

fn check_deadline(deadline: Instant, message: &'static str) -> io::Result<()> {
    if Instant::now() >= deadline {
        return Err(io::Error::new(io::ErrorKind::TimedOut, message));
    }
    Ok(())
}
fn wait_for_writer(deadline: Instant) -> io::Result<()> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(io::Error::new(io::ErrorKind::TimedOut, WRITE_TIMEOUT_MSG));
    }
    thread::sleep(remaining.min(Duration::from_millis(LOCK_POLL_INITIAL_MS)));
    check_deadline(deadline, WRITE_TIMEOUT_MSG)
}

/// RAII guard for a stdlib OS file lock that unlocks best-effort on drop.
pub(super) struct FileLockGuard {
    file: File,
}

impl FileLockGuard {
    /// Acquires an exclusive OS lock on `lock_path` by `deadline`.
    pub(super) fn acquire_exclusive(lock_path: &Path, deadline: Instant) -> io::Result<Self> {
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(lock_path)?;
        poll_lock(&file, deadline, File::try_lock, WRITE_TIMEOUT_MSG)?;
        Ok(Self { file })
    }

    /// Acquires a shared OS lock on `lock_path` only when it already exists (strictly read-only).
    pub(super) fn acquire_shared_if_present(
        lock_path: &Path,
        timeout: Duration,
    ) -> io::Result<Option<Self>> {
        let file = match File::open(lock_path) {
            Ok(f) => f,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(err),
        };
        if file.metadata().map(|m| m.is_dir()).unwrap_or(false) {
            return Err(io::Error::new(
                io::ErrorKind::IsADirectory,
                "activation evidence lock path is a directory",
            ));
        }
        poll_lock(
            &file,
            Instant::now() + timeout,
            File::try_lock_shared,
            "activation evidence read lock timed out",
        )?;
        Ok(Some(Self { file }))
    }
}

impl Drop for FileLockGuard {
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

fn poll_lock(
    file: &File,
    deadline: Instant,
    try_fn: fn(&File) -> Result<(), TryLockError>,
    timeout_msg: &'static str,
) -> io::Result<()> {
    let mut backoff_ms = LOCK_POLL_INITIAL_MS;
    let mut yield_attempts = 0usize;

    loop {
        check_deadline(deadline, timeout_msg)?;
        match try_fn(file) {
            Ok(()) => {
                if let Err(err) = check_deadline(deadline, timeout_msg) {
                    file.unlock()?;
                    return Err(err);
                }
                return Ok(());
            }
            Err(TryLockError::Error(err)) => return Err(err),
            Err(TryLockError::WouldBlock) => {
                let now = Instant::now();
                if now >= deadline {
                    return Err(io::Error::new(io::ErrorKind::TimedOut, timeout_msg));
                }
                if yield_attempts < LOCK_SPIN_YIELDS {
                    yield_attempts += 1;
                    thread::yield_now();
                } else {
                    let remaining = deadline.saturating_duration_since(now);
                    let wait = Duration::from_millis(backoff_ms).min(remaining);
                    thread::sleep(wait);
                    backoff_ms = (backoff_ms * 2).min(LOCK_POLL_MAX_MS);
                }
            }
        }
    }
}

struct TempFileGuard {
    path: Option<PathBuf>,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            let _ = fs::remove_file(path);
        }
    }
}

pub(super) fn trim_ascii_line(line: &[u8]) -> &[u8] {
    let start = line
        .iter()
        .position(|b| !matches!(b, b' ' | b'\t' | b'\r'))
        .unwrap_or(line.len());
    let end = line
        .iter()
        .rposition(|b| !matches!(b, b' ' | b'\t' | b'\r'))
        .map_or(start, |i| i + 1);
    &line[start..end]
}

fn create_unique_temp_file(path: &Path) -> io::Result<(File, PathBuf)> {
    let base_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("provider-activation.jsonl");
    let pid = std::process::id();

    let mut last_err = None;
    for _ in 0..TMP_CREATE_ATTEMPTS {
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp_path = path.with_file_name(format!("{base_name}.{pid}.{seq}.tmp"));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
        {
            Ok(file) => return Ok((file, tmp_path)),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
                last_err = Some(err);
            }
            Err(err) => return Err(err),
        }
    }
    Err(last_err.unwrap_or_else(|| {
        io::Error::new(io::ErrorKind::AlreadyExists, "failed to allocate temp file")
    }))
}

fn rename_with_bounded_retry(tmp_path: &Path, target_path: &Path) -> io::Result<()> {
    let mut backoff_ms = 2u64;
    for attempt in 0..RENAME_MAX_ATTEMPTS {
        match fs::rename(tmp_path, target_path) {
            Ok(()) => return Ok(()),
            Err(err)
                if attempt + 1 < RENAME_MAX_ATTEMPTS
                    && matches!(
                        err.kind(),
                        io::ErrorKind::PermissionDenied
                            | io::ErrorKind::WouldBlock
                            | io::ErrorKind::Interrupted
                    ) =>
            {
                thread::sleep(Duration::from_millis(backoff_ms));
                backoff_ms = (backoff_ms * 2).min(16);
            }
            Err(err) => return Err(err),
        }
    }
    unreachable!("loop always returns on final attempt")
}

/// Compacts `path` in-place via atomic sibling rename while the caller holds the exclusive OS lock.
/// Never falls back to destructive truncation; on failure the original file stays intact.
fn compact_evidence_file(path: &Path, max_entries: usize, max_bytes: usize) -> io::Result<()> {
    let raw = fs::read(path)?;
    let mut non_empty_count: usize = 0;
    for line in raw.split(|&b| b == b'\n') {
        if !trim_ascii_line(line).is_empty() {
            non_empty_count += 1;
        }
    }
    if non_empty_count <= max_entries && raw.len() <= max_bytes {
        return Ok(());
    }

    let mut kept: Vec<&[u8]> = Vec::new();
    let mut used_bytes: usize = 0;
    for line in raw.split(|&b| b == b'\n').rev() {
        let trimmed = trim_ascii_line(line);
        if trimmed.is_empty() {
            continue;
        }
        let line_bytes = trimmed.len() + 1;
        if kept.len() >= max_entries || used_bytes + line_bytes > max_bytes {
            break;
        }
        kept.push(trimmed);
        used_bytes += line_bytes;
    }
    kept.reverse();

    let mut content = Vec::with_capacity(used_bytes);
    for line in kept {
        content.extend_from_slice(line);
        content.push(b'\n');
    }

    let (mut tmp_file, tmp_path) = create_unique_temp_file(path)?;
    let mut guard = TempFileGuard::new(tmp_path.clone());
    tmp_file.write_all(&content)?;
    tmp_file.flush()?;
    drop(tmp_file);

    rename_with_bounded_retry(&tmp_path, path)?;
    guard.disarm();
    Ok(())
}

/// Resolves the local activation evidence JSONL path from `SB_ACTIVATION_PATH` or `USERPROFILE`.
#[must_use]
pub fn evidence_path() -> PathBuf {
    if let Ok(p) = env::var("SB_ACTIVATION_PATH") {
        if !p.trim().is_empty() {
            return PathBuf::from(p);
        }
    }
    let home = env::var("USERPROFILE")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| env::var("HOME").ok().filter(|s| !s.trim().is_empty()))
        .unwrap_or_else(|| ".".to_string());
    PathBuf::from(home)
        .join(".claude")
        .join("superbrain")
        .join("runtime")
        .join("provider-activation.jsonl")
}

/// Appends an activation record to the default local path, reporting failures to stderr without breaking hooks.
pub fn record_event(record: &ActivationRecord) {
    let _ = record_best_effort(
        &evidence_path(),
        record,
        MAX_EVIDENCE_ENTRIES,
        MAX_EVIDENCE_BYTES,
    );
}

/// Records an activation event best-effort, logging a sanitized diagnostic to stderr on failure.
pub(super) fn record_best_effort(
    path: &Path,
    record: &ActivationRecord,
    max_entries: usize,
    max_bytes: usize,
) -> Option<io::ErrorKind> {
    match record_to_path(path, record, max_entries, max_bytes) {
        Ok(()) => None,
        Err(err) => {
            RECORD_FAILURE_COUNT.fetch_add(1, Ordering::Relaxed);
            eprintln!(
                "sb-engine: activation telemetry write failed ({})",
                sanitize_io_error_code(&err)
            );
            Some(err.kind())
        }
    }
}

#[cfg(test)]
pub(super) fn record_failure_count() -> u64 {
    RECORD_FAILURE_COUNT.load(Ordering::Relaxed)
}

/// Appends an activation record to `path` under a bounded OS lock and enforces entry/byte bounds.
///
/// # Errors
/// Returns an [`io::Error`] if directory creation, bounded OS lock acquisition, append, or
/// non-destructive compaction fails.
pub fn record_to_path(
    path: &Path,
    record: &ActivationRecord,
    max_entries: usize,
    max_bytes: usize,
) -> io::Result<()> {
    record_to_path_with_timeout(path, record, max_entries, max_bytes, WRITE_LOCK_TIMEOUT)
}

pub(super) fn record_to_path_with_timeout(
    path: &Path,
    record: &ActivationRecord,
    max_entries: usize,
    max_bytes: usize,
    lock_timeout: Duration,
) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let mut line =
        serde_json::to_string(record).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    line.push('\n');

    let lock_path = lock_path_for(path);
    let deadline = Instant::now() + lock_timeout;
    let _permit = writer_ticket(&lock_path, deadline)?;
    let _lock = FileLockGuard::acquire_exclusive(&lock_path, deadline)?;

    let mut file = OpenOptions::new().create(true).append(true).open(path)?;
    file.write_all(line.as_bytes())?;
    file.flush()?;
    let current_len = usize::try_from(file.metadata()?.len()).unwrap_or(usize::MAX);
    drop(file);

    if max_entries == 0
        || max_bytes == 0
        || current_len > max_bytes
        || current_len > max_entries.saturating_mul(MIN_RECORD_BYTES)
    {
        compact_evidence_file(path, max_entries, max_bytes)?;
    }
    Ok(())
}

#[cfg(test)]
mod deadline_tests {
    use super::*;

    #[test]
    fn registry_sweeps_incrementally_without_replacing_live_queues() {
        let mut registry = Registry {
            paths: BTreeMap::new(),
            sweep: VecDeque::new(),
        };
        let owner = registry.queue(Path::new("owner"));
        let live: Vec<_> = (0..256)
            .map(|i| registry.queue(Path::new(&i.to_string())))
            .collect();
        drop(live);
        drop(registry.queue(Path::new("new")));
        assert!(registry.paths.len() >= 256);
        for i in 0..512 {
            drop(registry.queue(Path::new(&i.to_string())));
        }
        assert!(registry.paths.len() <= 3);
        assert_eq!(registry.paths.len(), registry.sweep.len());
        assert!(Arc::ptr_eq(&owner, &registry.queue(Path::new("owner"))));
    }

    #[test]
    fn live_waiters_follow_registration_order() {
        let path = Path::new("live-fifo");
        let deadline = Instant::now() + Duration::from_secs(5);
        let owner = writer_ticket(path, deadline).unwrap();
        let queue = writer_queue(path, deadline).unwrap();
        let order = Arc::new(Mutex::new(Vec::new()));
        let mut workers = Vec::new();
        for id in 0..32 {
            let seen = order.clone();
            workers.push(thread::spawn(move || {
                let _permit = writer_ticket(path, deadline).unwrap();
                seen.lock().unwrap().push(id);
                (POLLS.get(), PROBES.get())
            }));
            while lock_before(&queue, deadline).unwrap().len() != id + 2 {
                thread::yield_now();
            }
        }
        drop(owner);
        let (mut polls, mut probes) = (0, 0);
        for worker in workers {
            let (p, n) = worker.join().unwrap();
            polls += p;
            probes += n;
        }
        assert_eq!(*order.lock().unwrap(), (0..32).collect::<Vec<_>>());
        eprintln!("live_waiters=32 polls={polls} probes={probes} stale_pops=32");
        assert_eq!(probes, polls + 32);
    }

    #[test]
    fn retries_only_inspect_the_live_head() {
        let path = Path::new("bounded-retry");
        let owner = writer_ticket(path, Instant::now() + Duration::from_secs(1)).unwrap();
        for _ in 0..32 {
            let err = writer_ticket(path, Instant::now() + Duration::from_millis(3)).unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::TimedOut);
        }
        PROBES.set(0);
        POLLS.set(0);
        let err = writer_ticket(path, Instant::now() + Duration::from_millis(40)).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::TimedOut);
        eprintln!(
            "prior_timeouts=32 polls={} probes={}",
            POLLS.get(),
            PROBES.get()
        );
        assert!(POLLS.get() > 0);
        assert_eq!(PROBES.get(), POLLS.get());
        drop(owner);
        writer_ticket(path, Instant::now() + Duration::from_secs(1)).unwrap();
    }

    #[test]
    fn expired_writer_cannot_take_free_queue() {
        assert_eq!(
            writer_ticket(Path::new("expired"), Instant::now())
                .unwrap_err()
                .kind(),
            io::ErrorKind::TimedOut
        );
    }

    #[test]
    fn late_os_success_is_released() {
        let path = env::temp_dir().join("late-os-success.lock");
        let file = File::create(&path).unwrap();
        let other = File::open(&path).unwrap();
        let result = poll_lock(
            &file,
            Instant::now() + Duration::from_millis(10),
            |f| {
                f.try_lock()?;
                thread::sleep(Duration::from_millis(20));
                Ok(())
            },
            WRITE_TIMEOUT_MSG,
        );
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::TimedOut);
        other.try_lock().unwrap();
    }
    #[test]
    fn cancelled_waiter_does_not_bypass_owner() {
        let path = Path::new("cancelled-waiter");
        let owner = writer_ticket(path, Instant::now() + Duration::from_secs(1)).unwrap();
        for _ in 0..2 {
            let result = writer_ticket(path, Instant::now() + Duration::from_millis(5));
            assert_eq!(result.unwrap_err().kind(), io::ErrorKind::TimedOut);
        }
        drop(owner);
        writer_ticket(path, Instant::now() + Duration::from_secs(1)).unwrap();
    }
}
