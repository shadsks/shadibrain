use super::*;
use std::collections::{HashMap, HashSet};

// Accept only evidence where legacy secret and private filters are identity.
fn plain(text: &str) -> bool {
    text.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b' ' | b'\t'))
        && !["bearer", "akia", "0x"]
            .iter()
            .any(|s| text.to_ascii_lowercase().contains(s))
}

fn signature(text: &str) -> Option<String> {
    if !plain(text) || text.contains("  ") || text.contains('\t') {
        return None;
    }
    let lower = text.to_ascii_lowercase();
    let mut words = lower.split_ascii_whitespace().peekable();
    let mut out = Vec::new();
    while let Some(word) = words.next() {
        if word == "line"
            && words
                .peek()
                .is_some_and(|s| s.starts_with(|c: char| c.is_ascii_digit()))
        {
            if !words.next()?.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            out.push(":#");
        } else {
            out.push(word);
        }
    }
    Some(out.join(" ").chars().take(400).collect())
}

pub(super) fn promote(arg: &str) -> Option<Value> {
    let input: Value = serde_json::from_str(arg).ok()?;
    if input.as_object()?.len() != 1 {
        return None;
    }
    let rows = input
        .get("episodes")
        .or_else(|| input.get("records"))?
        .as_array()?;
    let mut groups = HashMap::new();
    let mut ordered = Vec::new();
    for row in rows {
        let obj = row.as_object()?;
        let field = |key: &str| obj.get(key).map_or(Some(""), Value::as_str);
        let thread = field("thread_id")?;
        let error = field("error")?;
        let problem = signature(field("problem")?)?;
        let sig = if error.is_empty() {
            problem
        } else {
            signature(error)?
        };
        let repo = obj.get("repo");
        if repo.is_some_and(|v| !v.is_string()) {
            return None;
        }
        let solution = obj
            .get("solution")
            .map_or(Some("Investigate repeated failure"), Value::as_str)?;
        if !plain(solution) {
            return None;
        }
        if thread.is_empty() || sig.is_empty() {
            continue;
        }
        let i = *groups
            .entry((repo.and_then(Value::as_str), sig.clone()))
            .or_insert_with(|| {
                ordered.push((HashSet::new(), sig, ""));
                ordered.len() - 1
            });
        ordered[i].0.insert(thread);
        ordered[i].2 = solution;
    }
    let drafts: Vec<_> = ordered
        .into_iter()
        .filter(|g| g.0.len() >= 3)
        .map(|(_, sig, fix)| format!("- {sig}\n  Fix: {fix}"))
        .collect();
    Some(json!({"ok":true,"drafts":drafts}))
}

#[cfg(test)]
mod validation {
    use super::*;

    fn rejected(row: Value) {
        let input = json!({"episodes": [row]});
        assert!(promote(&input.to_string()).is_none());
    }

    #[test]
    fn empty_thread_checks_solution() {
        rejected(json!({"thread_id":"","error":"Oops","solution":"token=x"}));
    }

    #[test]
    fn missing_signature_checks_repo() {
        rejected(json!({"thread_id":"a","repo":42}));
    }

    #[test]
    fn explicit_null_repo_is_invalid() {
        rejected(json!({"thread_id":"a","error":"Oops","repo":null}));
    }

    #[test]
    fn error_does_not_hide_invalid_problem() {
        rejected(json!({"thread_id":"a","error":"Oops","problem":42}));
        rejected(json!({"thread_id":"a","error":"Oops","problem":"bad!"}));
    }

    #[test]
    fn omissions_still_skip_incomplete_rows() {
        let input = json!({"records":[{},{"thread_id":"a"},{"problem":"Oops"}]});
        assert_eq!(
            promote(&input.to_string()),
            Some(json!({"ok":true,"drafts":[]}))
        );
    }
}
