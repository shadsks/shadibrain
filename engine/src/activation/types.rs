//! Canonical provider activation types and domain-separated session anonymization.

use serde::{Deserialize, Serialize};
use std::fmt;
use std::time::{SystemTime, UNIX_EPOCH};

/// Canonical providers tracked for activation coverage.
pub const EXPECTED_PROVIDERS: [Provider; 5] = [
    Provider::Antigravity,
    Provider::Claude,
    Provider::Codex,
    Provider::Cursor,
    Provider::Gemini,
];

/// Core hook lifecycle and tool events expected for full provider coverage.
pub const CORE_EVENTS: [HookEvent; 4] = [
    HookEvent::SessionStart,
    HookEvent::PreToolUse,
    HookEvent::PostToolUse,
    HookEvent::Stop,
];

/// Canonical hook provider identifier (closed enum; never persists raw untrusted strings).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Antigravity,
    Claude,
    Codex,
    Cursor,
    Gemini,
    Unknown,
}

impl Provider {
    /// Parses a provider name or alias into a canonical [`Provider`], mapping unrecognized values to [`Provider::Unknown`].
    #[must_use]
    pub fn parse(raw: &str) -> Self {
        let norm = raw.trim().to_ascii_lowercase();
        if norm.is_empty() {
            return Self::Unknown;
        }
        if matches!(
            norm.as_str(),
            "claude"
                | "cc"
                | "claude-code"
                | "claude_code"
                | "claudeagent"
                | "claude-agent"
                | "claude_agent"
        ) || norm.starts_with("claudeagent_")
            || norm.starts_with("claude_")
        {
            return Self::Claude;
        }
        if matches!(norm.as_str(), "antigravity" | "agy")
            || norm.starts_with("antigravity_")
            || norm.starts_with("antigravity-")
        {
            return Self::Antigravity;
        }
        if matches!(norm.as_str(), "codex" | "openai-codex" | "openai_codex")
            || norm.starts_with("codex_")
        {
            return Self::Codex;
        }
        if matches!(norm.as_str(), "cursor" | "cursor-agent" | "cursor_agent")
            || norm.starts_with("cursor_")
        {
            return Self::Cursor;
        }
        if matches!(norm.as_str(), "gemini" | "gemini-cli" | "gemini_cli")
            || norm.starts_with("gemini_")
        {
            return Self::Gemini;
        }
        Self::Unknown
    }

    /// Resolves provider from explicit CLI argument first, then payload hint, never defaulting to Antigravity.
    #[must_use]
    pub fn resolve(cli_arg: Option<&str>, payload_hint: Option<&str>) -> Self {
        if let Some(arg) = cli_arg.map(str::trim).filter(|s| !s.is_empty()) {
            return Self::parse(arg);
        }
        if let Some(hint) = payload_hint.map(str::trim).filter(|s| !s.is_empty()) {
            return Self::parse(hint);
        }
        Self::Unknown
    }

    /// Returns the stable lowercase wire name of the provider.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Antigravity => "antigravity",
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Cursor => "cursor",
            Self::Gemini => "gemini",
            Self::Unknown => "unknown",
        }
    }
}

impl fmt::Display for Provider {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Canonical hook event kind (closed enum; never persists arbitrary raw strings).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum HookEvent {
    SessionStart,
    PreToolUse,
    PostToolUse,
    PreInvocation,
    UserPromptSubmit,
    Stop,
    Other,
}

impl HookEvent {
    /// Classifies a CLI or provider-native event name into a canonical [`HookEvent`].
    #[must_use]
    pub fn classify(raw: &str) -> Self {
        let norm = raw.trim().to_ascii_lowercase();
        match norm.as_str() {
            "sessionstart" | "session_start" | "session-start" => Self::SessionStart,
            "pretooluse"
            | "pre_tool_use"
            | "pre-tool"
            | "beforetool"
            | "before_tool"
            | "beforeshellexecution"
            | "beforereadfile" => Self::PreToolUse,
            "posttooluse"
            | "post_tool_use"
            | "post-tool"
            | "aftertool"
            | "after_tool"
            | "afterfileedit"
            | "aftershellexecution" => Self::PostToolUse,
            "preinvocation" | "pre_invocation" | "pre-invoke" | "preinvoke" => Self::PreInvocation,
            "userpromptsubmit" | "user_prompt_submit" | "beforeagent" | "before_agent" => {
                Self::UserPromptSubmit
            }
            "stop" | "sessionend" | "session_end" | "session-end" | "subagentstop"
            | "subagent_stop" | "precompact" | "pre_compact" | "pre-compact" => Self::Stop,
            _ => Self::Other,
        }
    }

    /// Returns the stable wire name of the hook event.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SessionStart => "SessionStart",
            Self::PreToolUse => "PreToolUse",
            Self::PostToolUse => "PostToolUse",
            Self::PreInvocation => "PreInvocation",
            Self::UserPromptSubmit => "UserPromptSubmit",
            Self::Stop => "Stop",
            Self::Other => "Other",
        }
    }
}

/// Canonical outcome of a hook invocation (closed enum; never stores guard reasons, content, or paths).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActivationResult {
    Allow,
    Block,
    Warn,
    Error,
}

impl ActivationResult {
    /// Maps a hook decision string to a canonical [`ActivationResult`].
    #[must_use]
    pub fn from_decision(decision: &str) -> Self {
        match decision.trim().to_ascii_lowercase().as_str() {
            "allow" | "ok" => Self::Allow,
            "block" | "deny" => Self::Block,
            "warn" => Self::Warn,
            _ => Self::Error,
        }
    }

    /// Returns the stable lowercase wire name of the result.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Allow => "allow",
            Self::Block => "block",
            Self::Warn => "warn",
            Self::Error => "error",
        }
    }
}

/// Bounded `loop_breaker` error code (closed enum; never retains raw payloads or session keys).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoopBreakerError {
    DbOpenFailed,
    DbWriteFailed,
    Other,
}

impl LoopBreakerError {
    /// Classifies an optional nested `loop_breaker.error` string into a bounded label.
    #[must_use]
    pub fn from_code(raw: Option<&str>) -> Self {
        match raw {
            Some("db_open_failed") => Self::DbOpenFailed,
            Some("db_write_failed") => Self::DbWriteFailed,
            _ => Self::Other,
        }
    }

    /// Returns the stable bounded snake_case label.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DbOpenFailed => "db_open_failed",
            Self::DbWriteFailed => "db_write_failed",
            Self::Other => "other",
        }
    }
}

/// Single bounded activation evidence record with zero raw identifiers, content, or paths.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActivationRecord {
    pub ts: u64,
    pub event: HookEvent,
    pub provider: Provider,
    pub result: ActivationResult,
    pub elapsed_us: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub loop_breaker_error: Option<LoopBreakerError>,
}

impl ActivationRecord {
    /// Creates a timestamped activation record, anonymizing any available session identifier.
    #[must_use]
    pub fn new(
        event: HookEvent,
        provider: Provider,
        result: ActivationResult,
        elapsed_us: u128,
        raw_session_id: Option<&str>,
    ) -> Self {
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        Self {
            ts,
            event,
            provider,
            result,
            elapsed_us: u64::try_from(elapsed_us).unwrap_or(u64::MAX),
            session_hash: anonymize_session_id(provider, raw_session_id),
            loop_breaker_error: None,
        }
    }

    /// Attaches an optional bounded `loop_breaker` error code to the activation record.
    #[must_use]
    pub const fn with_loop_breaker_error(mut self, err: Option<LoopBreakerError>) -> Self {
        self.loop_breaker_error = err;
        self
    }
}

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/// Pure Rust FIPS 180-4 SHA-256 (zero external deps, zero unsafe).
pub(crate) fn sha256(data: &[u8]) -> [u8; 32] {
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(data.len() + 72);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while padded.len() % 64 != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for (i, &word) in chunk.as_chunks::<4>().0.iter().enumerate() {
            w[i] = u32::from_be_bytes(word);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        for (dst, add) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *dst = dst.wrapping_add(add);
        }
    }

    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..(i + 1) * 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

/// Computes a 16-hex-char domain-separated SHA-256 anonymous correlation token for a session ID.
#[must_use]
pub fn anonymize_session_id(provider: Provider, raw_session_id: Option<&str>) -> Option<String> {
    let trimmed = raw_session_id?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut material = Vec::with_capacity(32 + trimmed.len());
    material.extend_from_slice(b"sb-activation-v1\0");
    material.extend_from_slice(provider.as_str().as_bytes());
    material.push(0);
    material.extend_from_slice(trimmed.as_bytes());

    let digest = sha256(&material);
    let mut hex = String::with_capacity(16);
    for byte in &digest[..8] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Some(hex)
}
