//! Bounded, privacy-preserving local provider activation evidence and read-only summary.

mod normalize;
mod store;
mod summary;
mod types;

pub(crate) use types::sha256;

#[cfg(test)]
mod stress_tests;
#[cfg(test)]
mod tests;

#[allow(unused_imports)]
pub use normalize::{normalize_hook_input, NormalizedHookInput};
#[allow(unused_imports)]
pub use store::{
    evidence_path, record_event, record_to_path, MAX_EVIDENCE_BYTES, MAX_EVIDENCE_ENTRIES,
};
pub use summary::summarize_default;
#[cfg(test)]
pub use summary::summarize_path;
#[allow(unused_imports)]
pub use types::{
    anonymize_session_id, ActivationRecord, ActivationResult, HookEvent, LoopBreakerError,
    Provider, CORE_EVENTS, EXPECTED_PROVIDERS,
};
