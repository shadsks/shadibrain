use super::*;
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};

#[test]
fn same_run_only() {
    let r = run_engine(
        "485",
        r#"{"runs":[{"run_id":"a","status":"rolled_back"},{"run_id":"b","status":"cancelled"}],"items":[{"run_id":"b","ordinal":3,"status":"failed","output":"timeout"},{"run_id":"a","ordinal":2,"status":"failed","stderr":"test failed"},{"run_id":"a","ordinal":1,"status":"failed","output":"syntax error"}]}"#,
    );
    assert_eq!(r["projects"]["unknown"]["errors"], json!({"tests":1}));
    assert_eq!(
        run_engine("485", r#"{"runs":[["x","rolled_back"]]}"#)["ok"],
        false
    );
}

#[test]
fn evidence() {
    assert_eq!(
        run_engine("146", "TS1234 FAIL 401")["categories"],
        json!(["syntax_type", "test_assertion", "permission_auth"])
    );
    assert_eq!(
        run_engine("146", r#"{"kind":"command","text":"FAIL"}"#)["outcome"],
        "unknown"
    );
    assert_eq!(run_engine("146", r#"{"kind":"other"}"#)["ok"], false);
    assert_eq!(
        run_engine("485", r#"{"runs":[{"run_id":"x","status":"cancelled"}]}"#)["rolled_back"],
        0
    );
    assert_eq!(run_engine("485", r#"{"runs":[{}]}"#)["ok"], false);
}

pub(super) fn evaluate(spec: &EngineSpec, arg: &str, meta: EngineOperationalMeta) -> Value {
    let result = if spec.id == 679 {
        gotcha::promote(arg)
    } else if spec.id == 146 {
        classify(arg)
    } else {
        autopsy(arg)
    };
    let mut out = result.unwrap_or_else(
        || json!({"ok":false,"status":"invalid_input","error":"Invalid or missing evidence"}),
    );
    out["id"] = json!(spec.id);
    out["slug"] = json!(spec.slug);
    out["gen"] = json!(spec.gen);
    out["runtime"] = json!("rust-native");
    out["operational"] = meta.to_json();
    out
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Activity {
    kind: String,
    #[serde(default = "unknown_outcome")]
    outcome: String,
    #[serde(default)]
    text: String,
}

fn unknown_outcome() -> String {
    "unknown".into()
}

fn classify(arg: &str) -> Option<Value> {
    let arg = arg.trim();
    if arg.is_empty() || arg.starts_with('[') {
        return None;
    }
    let row: Activity = if arg.starts_with('{') {
        let activity: Activity = serde_json::from_str(arg).ok()?;
        if !matches!(activity.kind.as_str(), "command" | "dynamic_tool") {
            return None;
        }
        activity
    } else {
        Activity {
            kind: "text".into(),
            outcome: unknown_outcome(),
            text: arg.into(),
        }
    };
    let outcome = row.outcome.as_str();
    if !matches!(
        outcome,
        "failed" | "unknown" | "completed" | "cancelled" | "canceled"
    ) {
        return None;
    }
    if outcome == "failed" && row.text.trim().is_empty() {
        return None;
    }
    let mut hits = if outcome == "failed" || row.kind == "text" {
        taxonomy(&row.text.to_lowercase())
    } else {
        vec![]
    };
    if hits.is_empty() {
        hits.push("unknown")
    }
    Some(
        json!({"ok":true,"status":"ok","kind":row.kind,"outcome":outcome,"primary":hits[0],"categories":hits}),
    )
}

const TAXONOMY: &[(&str, &[&str])] = &[
    (
        "quota",
        &[
            "429",
            "ratelimit",
            "rate limit",
            "rate_limit",
            "rate-limit",
            "quota",
            "exhausted",
            "cooldown",
        ],
    ),
    (
        "env_trap",
        &[
            "not recognized",
            "enoent",
            "modulenotfounderror",
            "cannot find module",
            "ps5.1",
            "&&",
        ],
    ),
    (
        "syntax_type",
        &[
            "syntaxerror",
            "typeerror",
            "indentationerror",
            "referenceerror",
        ],
    ),
    ("test_assertion", &["assertionerror", "fail", "not ok"]),
    (
        "permission_auth",
        &[
            "eacces",
            "401",
            "403",
            "unauthorized",
            "invalid_grant",
            "not logged in",
        ],
    ),
    (
        "timeout_stall",
        &["timeoutexpired", "timed out", "etimedout", "stalled"],
    ),
];

fn taxonomy(t: &str) -> Vec<&'static str> {
    let ts = t.match_indices("ts").any(|(i, _)| {
        t.as_bytes()[i + 2..]
            .get(..4)
            .is_some_and(|s| s.iter().all(u8::is_ascii_digit))
    });
    let expected = t.lines().any(|l| {
        l.split_once("expected ")
            .is_some_and(|(_, s)| s.contains(" received"))
    });
    let mut out = vec![];
    for &(key, patterns) in TAXONOMY {
        let extra = match key {
            "syntax_type" => ts,
            "test_assertion" => expected,
            _ => false,
        };
        if extra || patterns.iter().any(|p| t.contains(p)) {
            out.push(key)
        }
    }
    out
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    runs: Vec<Run>,
    #[serde(default)]
    items: Vec<Item>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Run {
    run_id: String,
    status: String,
    #[serde(default)]
    project_id: String,
    #[serde(default)]
    provider: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    error: String,
    #[serde(default, rename = "errorMessage")]
    message: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Item {
    run_id: String,
    status: String,
    ordinal: u64,
    #[serde(default)]
    error: String,
    #[serde(default)]
    output: String,
    #[serde(default)]
    stderr: String,
}

fn valid(status: &str) -> bool {
    matches!(
        status,
        "completed" | "failed" | "cancelled" | "canceled" | "unknown" | "running"
    )
}
fn autopsy(arg: &str) -> Option<Value> {
    // Serde also accepts positional sequences for structs. Require named evidence.
    let raw: Value = serde_json::from_str(arg).ok()?;
    for rows in raw.as_object()?.values() {
        if !rows.as_array()?.iter().all(Value::is_object) {
            return None;
        }
    }
    let mut s: Snapshot = serde_json::from_str(arg).ok()?;
    if s.runs.is_empty() {
        return None;
    }
    let mut ids = BTreeSet::new();
    for r in &s.runs {
        if r.run_id.trim().is_empty()
            || !ids.insert(&r.run_id)
            || !(valid(&r.status) || r.status == "rolled_back")
        {
            return None;
        }
    }
    let mut seen = BTreeSet::new();
    let mut last = BTreeMap::new();
    for i in &s.items {
        if !ids.contains(&i.run_id) || !valid(&i.status) || !seen.insert((&i.run_id, i.ordinal)) {
            return None;
        }
        if i.status == "failed"
            && last
                .get(&i.run_id)
                .is_none_or(|old: &&Item| old.ordinal < i.ordinal)
        {
            last.insert(&i.run_id, i);
        }
    }
    s.runs.sort_by(|a, b| a.run_id.cmp(&b.run_id));
    let mut projects = BTreeMap::<String, Stats>::new();
    let mut total = 0;
    for r in s.runs.into_iter().filter(|r| r.status == "rolled_back") {
        let stats = projects.entry(label(&r.project_id).into()).or_default();
        let (key, rule) = hazard(&r, last.get(&r.run_id).copied());
        stats.record(&r, key, rule);
        total += 1;
    }
    Some(json!({"ok":true,"status":"ok","rolled_back":total,"projects":projects}))
}
// Project and provider labels appear verbatim as JSON keys. Use non-sensitive
// identifiers. Only titles and failure text are reduced to categories.
fn label(s: &str) -> &str {
    if s.is_empty() {
        "unknown"
    } else {
        s
    }
}
#[derive(Default, serde::Serialize)]
struct Stats {
    providers: BTreeMap<String, usize>,
    titles: BTreeMap<String, usize>,
    errors: BTreeMap<String, usize>,
    count: usize,
    constraints: Vec<&'static str>,
    #[serde(skip)]
    order: Vec<(&'static str, &'static str)>,
}
impl Stats {
    fn record(&mut self, r: &Run, key: &'static str, rule: &'static str) {
        self.count += 1;
        *self.providers.entry(label(&r.provider).into()).or_default() += 1;
        *self.titles.entry(title(&r.title)).or_default() += 1;
        if !self.errors.contains_key(key) {
            self.order.push((key, rule))
        }
        *self.errors.entry(key.into()).or_default() += 1;
        let mut ranked = self.order.clone();
        ranked.sort_by_key(|(k, _)| std::cmp::Reverse(self.errors[*k]));
        self.constraints = ranked.iter().map(|x| x.1).collect();
    }
}
fn title(t: &str) -> String {
    let lower = t.trim_start().to_lowercase();
    if let Some(task) = lower
        .split([':', ' ', '\t', '\n', '\r'])
        .next()
        .and_then(|s| s.strip_prefix('t'))
    {
        let suffix = task.trim_start_matches(|c: char| c.is_ascii_digit());
        if suffix.len() < task.len() && suffix.chars().all(|c| c.is_ascii_lowercase()) {
            return if suffix.ends_with('r') {
                "review"
            } else if suffix.is_empty() {
                "base"
            } else {
                "rework"
            }
            .into();
        }
    }
    lower
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .find(|s| {
            matches!(
                *s,
                "review" | "fix" | "build" | "test" | "audit" | "refactor" | "deploy"
            )
        })
        .unwrap_or("other")
        .into()
}
const HAZARDS: &[(&str, &[&str], &str)] = &[
    (
        "timeout",
        &["timeout", "timed out", "deadline exceeded"],
        "Do not retry unchanged after a timeout. Bound the slow step.",
    ),
    (
        "permissions",
        &[
            "permission denied",
            "access denied",
            "unauthorized",
            "forbidden",
        ],
        "Do not retry without checking access.",
    ),
    (
        "broken_imports",
        &[
            "broken module",
            "missing module",
            "unresolved module",
            "invalid module",
            "broken import",
            "missing import",
            "unresolved import",
            "invalid import",
            "modulenotfounderror",
            "importerror",
            "cannot find module",
            "cannot import",
            "no module named",
            "failed to resolve import",
        ],
        "Do not edit callers before checking import resolution.",
    ),
    (
        "syntax",
        &["syntaxerror", "syntax error", "parsererror"],
        "Do not proceed until the changed files parse.",
    ),
    (
        "tests",
        &["assertionerror", "test failed", "failed test", "not ok"],
        "Do not weaken failing assertions. Reproduce the failure.",
    ),
    (
        "conflict",
        &["merge conflict", "patch failed", "context mismatch"],
        "Do not reapply the patch before refreshing its context.",
    ),
];

fn hazard(r: &Run, item: Option<&Item>) -> (&'static str, &'static str) {
    let t = [&r.error, &r.message]
        .into_iter()
        .chain(
            item.into_iter()
                .flat_map(|i| [&i.error, &i.output, &i.stderr]),
        )
        .find(|s| !s.is_empty())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();
    for &(key, patterns, rule) in HAZARDS {
        if patterns.iter().any(|p| t.contains(p)) {
            return (key, rule);
        }
    }
    (
        "unknown",
        "Do not repeat the rollback without identifying the failure first.",
    )
}
