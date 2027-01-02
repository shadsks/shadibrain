//! Normalization of legacy nested and provider-native hook stdin envelopes.

use serde_json::{Map, Value};

/// Normalized view of hook stdin supporting legacy nested `payload` and provider-native shapes.
#[derive(Debug, Clone, PartialEq)]
pub struct NormalizedHookInput {
    pub event: String,
    pub tool_name: String,
    pub payload: Value,
    pub provider_hint: Option<String>,
    pub session_id: Option<String>,
    pub burn_pct: Option<u32>,
    pub malformed: bool,
}

const SESSION_KEYS: &[&str] = &[
    "session_id",
    "sessionId",
    "session_key",
    "sessionKey",
    "conversation_id",
    "conversationId",
];
const EVENT_KEYS: &[&str] = &["event", "hook_event_name", "hookEventName"];
const PROVIDER_KEYS: &[&str] = &["provider", "source_provider", "client"];
const TOOL_INPUT_KEYS: &[&str] = &["tool_input", "toolInput", "arguments", "input"];
const TOOL_CALL_KEYS: &[&str] = &["toolCall", "tool_call"];
const TOOL_RESPONSE_KEYS: &[&str] = &[
    "tool_response",
    "toolResponse",
    "tool_result",
    "toolResult",
    "tool_output",
];
const ERROR_KEYS: &[&str] = &["exit_code", "exit_status", "is_error", "error"];
const ENVELOPE_METADATA_KEYS: &[&str] = &[
    "event",
    "hook_event_name",
    "hookEventName",
    "tool_name",
    "toolName",
    "provider",
    "source_provider",
    "client",
    "transcript_path",
    "cwd",
];

fn first_str_in(obj: &Map<String, Value>, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(s) = obj.get(*key).and_then(Value::as_str) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn first_u32_in(obj: &Map<String, Value>, key: &str) -> Option<u32> {
    obj.get(key)
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
}

fn extract_tool_name(obj: &Map<String, Value>) -> Option<String> {
    if let Some(name) = first_str_in(obj, &["tool_name", "toolName", "tool"]) {
        return Some(name);
    }
    for key in TOOL_CALL_KEYS {
        if let Some(tc) = obj.get(*key).and_then(Value::as_object) {
            if let Some(name) = first_str_in(tc, &["name", "tool_name", "toolName"]) {
                return Some(name);
            }
        }
    }
    None
}

fn extract_session_id(obj: &Map<String, Value>) -> Option<String> {
    if let Some(sid) = first_str_in(obj, SESSION_KEYS) {
        return Some(sid);
    }
    if let Some(nested) = obj.get("payload").and_then(Value::as_object) {
        if let Some(sid) = first_str_in(nested, SESSION_KEYS) {
            return Some(sid);
        }
        for key in TOOL_INPUT_KEYS {
            if let Some(ti) = nested.get(*key).and_then(Value::as_object) {
                if let Some(sid) = first_str_in(ti, SESSION_KEYS) {
                    return Some(sid);
                }
            }
        }
    }
    for key in TOOL_INPUT_KEYS.iter().chain(TOOL_CALL_KEYS.iter()) {
        if let Some(sub) = obj.get(*key).and_then(Value::as_object) {
            if let Some(sid) = first_str_in(sub, SESSION_KEYS) {
                return Some(sid);
            }
        }
    }
    None
}

fn merge_object(dst: &mut Map<String, Value>, src: &Map<String, Value>) {
    for (k, v) in src {
        dst.insert(k.clone(), v.clone());
    }
}

fn merge_maybe_json_object(dst: &mut Map<String, Value>, val: &Value) {
    match val {
        Value::Object(map) => merge_object(dst, map),
        Value::String(s) if s.trim_start().starts_with('{') => {
            if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(s) {
                merge_object(dst, &map);
            }
        }
        _ => {}
    }
}

fn promote_nested_layers(dst: &mut Map<String, Value>, src: &Map<String, Value>) {
    for key in TOOL_RESPONSE_KEYS {
        if let Some(resp) = src.get(*key).and_then(Value::as_object) {
            for err_key in ERROR_KEYS {
                if let Some(v) = resp.get(*err_key) {
                    dst.entry((*err_key).to_string())
                        .or_insert_with(|| v.clone());
                }
            }
        }
    }
    for key in TOOL_INPUT_KEYS {
        if let Some(val) = src.get(*key) {
            merge_maybe_json_object(dst, val);
        }
    }
    for key in TOOL_CALL_KEYS {
        if let Some(tc) = src.get(*key).and_then(Value::as_object) {
            for arg_key in ["args", "arguments", "input"] {
                if let Some(val) = tc.get(arg_key) {
                    merge_maybe_json_object(dst, val);
                }
            }
        }
    }
}

fn has_native_fields(obj: &Map<String, Value>) -> bool {
    TOOL_INPUT_KEYS
        .iter()
        .chain(TOOL_CALL_KEYS.iter())
        .chain(TOOL_RESPONSE_KEYS.iter())
        .chain(["prompt", "command", "cmd", "CommandLine"].iter())
        .any(|k| obj.contains_key(*k))
}

impl NormalizedHookInput {
    /// Returns the normalized payload enriched with `session_id` when available for `PostToolUse`.
    #[must_use]
    pub fn payload_for_post_tool(&self) -> Value {
        let Some(ref sid) = self.session_id else {
            return self.payload.clone();
        };
        let mut out = self.payload.clone();
        if let Some(map) = out.as_object_mut() {
            if first_str_in(map, &["session_key", "session_id"]).is_none() {
                map.insert("session_id".to_string(), Value::String(sid.clone()));
            }
        }
        out
    }
}

fn build_normalized_payload(
    obj: &Map<String, Value>,
    nested_payload_obj: Option<&Map<String, Value>>,
) -> Value {
    if let Some(raw_p) = obj.get("payload") {
        if !raw_p.is_object() && !raw_p.is_null() && !has_native_fields(obj) {
            return raw_p.clone();
        }
        if let Some(p_obj) = nested_payload_obj {
            let mut merged = if has_native_fields(obj) {
                let mut base = obj.clone();
                for meta in ENVELOPE_METADATA_KEYS {
                    base.remove(*meta);
                }
                merge_object(&mut base, p_obj);
                base
            } else {
                p_obj.clone()
            };
            promote_nested_layers(&mut merged, p_obj);
            promote_nested_layers(&mut merged, obj);
            return Value::Object(merged);
        }
    }
    let mut merged = obj.clone();
    for meta in ENVELOPE_METADATA_KEYS {
        merged.remove(*meta);
    }
    promote_nested_layers(&mut merged, obj);
    Value::Object(merged)
}

/// Normalizes raw hook stdin JSON across legacy nested payloads and provider-native envelopes.
#[must_use]
pub fn normalize_hook_input(raw: &str) -> NormalizedHookInput {
    if raw.trim().is_empty() {
        return NormalizedHookInput {
            event: String::new(),
            tool_name: String::new(),
            payload: Value::Null,
            provider_hint: None,
            session_id: None,
            burn_pct: None,
            malformed: false,
        };
    }

    let parsed: Value = match serde_json::from_str(raw) {
        Ok(v) => v,
        Err(_) => {
            return NormalizedHookInput {
                event: String::new(),
                tool_name: String::new(),
                payload: Value::String(raw.to_string()),
                provider_hint: None,
                session_id: None,
                burn_pct: None,
                malformed: true,
            };
        }
    };

    let Some(obj) = parsed.as_object() else {
        let is_malformed = !parsed.is_null();
        return NormalizedHookInput {
            event: String::new(),
            tool_name: String::new(),
            payload: parsed,
            provider_hint: None,
            session_id: None,
            burn_pct: None,
            malformed: is_malformed,
        };
    };

    let nested_payload_obj = obj.get("payload").and_then(Value::as_object);
    let event = first_str_in(obj, EVENT_KEYS)
        .or_else(|| nested_payload_obj.and_then(|p| first_str_in(p, EVENT_KEYS)))
        .unwrap_or_default();
    let provider_hint = first_str_in(obj, PROVIDER_KEYS)
        .or_else(|| nested_payload_obj.and_then(|p| first_str_in(p, PROVIDER_KEYS)));
    let session_id = extract_session_id(obj);
    let tool_name = extract_tool_name(obj)
        .or_else(|| nested_payload_obj.and_then(extract_tool_name))
        .unwrap_or_default();
    let burn_pct = first_u32_in(obj, "burn_pct")
        .or_else(|| nested_payload_obj.and_then(|p| first_u32_in(p, "burn_pct")));
    let payload = build_normalized_payload(obj, nested_payload_obj);

    NormalizedHookInput {
        event,
        tool_name,
        payload,
        provider_hint,
        session_id,
        burn_pct,
        malformed: false,
    }
}
