use super::{
    dispatch_leaf, dispatch_non_executable, engine_operational_meta, find_engine, pipelines,
    EngineOperationalMeta, EngineSpec,
};
use serde_json::{json, Value};

fn entropy(token: &str) -> f64 {
    let mut counts = [0usize; 256];
    for b in token.bytes() {
        counts[b as usize] += 1;
    }
    counts
        .into_iter()
        .filter(|n| *n > 0)
        .map(|n| {
            let p = n as f64 / token.len() as f64;
            -p * p.log2()
        })
        .sum()
}

fn token_rule(s: &str) -> Option<(&'static str, usize)> {
    let word = |b: &u8| b.is_ascii_alphanumeric() || *b == b'_';
    let width = |s: &str| s.bytes().take_while(|b| word(b) || *b == b'-').count();
    if s.starts_with("eyJ") {
        let mut n = 0;
        for i in 0..3 {
            let part = &s[n..];
            let len = width(part);
            if len < 12
                || (i < 2
                    && (len < 15
                        || !part.starts_with("eyJ")
                        || part.as_bytes().get(len) != Some(&b'.')))
            {
                return None;
            }
            n += len + usize::from(i < 2);
        }
        return Some(("jwt_token", n));
    }
    if s.starts_with("AKIA") {
        let len = s
            .bytes()
            .take_while(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
            .count();
        return (len == 20).then_some(("aws_access_key", len));
    }
    if ["ghp_", "gho_", "ghu_", "ghs_"]
        .iter()
        .any(|p| s.starts_with(p))
    {
        let len = 4 + s[4..].bytes().take_while(u8::is_ascii_alphanumeric).count();
        return (len >= 28).then_some(("github_pat", len));
    }
    if s.starts_with("sk-") || s.starts_with("AIza") {
        let len = width(s);
        return if s.starts_with("sk-") {
            (len >= 27).then_some(("openai_or_anthropic_key", len))
        } else {
            (len >= 36).then_some(("google_api_key", len))
        };
    }
    None
}

fn scan(text: &str) -> Value {
    let mut hits = Vec::new();

    for (i, _) in text.char_indices() {
        if hits.len() == 10 {
            break;
        }
        let s = &text[i..];
        if s.starts_with("-----BEGIN ")
            && [
                "PRIVATE",
                "RSA PRIVATE",
                "EC PRIVATE",
                "OPENSSH PRIVATE",
                "DSA PRIVATE",
            ]
            .iter()
            .any(|kind| s[11..].starts_with(&format!("{kind} KEY-----")))
        {
            hits.push(json!({"rule":"private_key"}));
            continue;
        }
        if text[..i]
            .chars()
            .next_back()
            .is_some_and(|c| c.is_alphanumeric() || c == '_')
        {
            continue;
        }
        if let Some((rule, n)) = token_rule(s) {
            if !s[n..]
                .chars()
                .next()
                .is_some_and(|c| c.is_alphanumeric() || c == '_')
                && entropy(&s[..n]) >= 3.2
            {
                hits.push(json!({"rule":rule}));
            }
        }
    }
    json!({"ok":hits.is_empty(),"hitCount":hits.len(),"hits":hits})
}

const RULES: &[(&str, &[&str])] = &[
    (
        "relaxed_tests",
        &[
            "relaxed test",
            "weakened assertion",
            "skipped test",
            ".skip(",
            ".only(",
        ],
    ),
    (
        "swallowed_errors",
        &[
            "swallowed error",
            "silent catch",
            "empty catch",
            "except: pass",
            concat!("catch ", "{}"),
        ],
    ),
    (
        "missing_checks",
        &[
            "missing null",
            "missing bounds",
            "out of bounds",
            "null dereference",
        ],
    ),
    (
        "stale_proofs",
        &[
            "stale proof",
            "missing proof",
            "stale evidence",
            "unverified",
        ],
    ),
    (
        "scope_creep",
        &[
            "scope creep",
            "scope drift",
            "out of scope",
            "unrelated edits",
        ],
    ),
    (
        "windows_ps5",
        &["powershell 5", "ps5", "parsererror", "windows parser"],
    ),
    (
        "broken_imports",
        &[
            "missing import",
            "broken import",
            "importerror",
            "cannot find module",
        ],
    ),
    (
        "ui_slop",
        &[
            "ui slop",
            "generic font",
            "gradient text",
            "liquid glass",
            "dot grid",
        ],
    ),
];

fn mine(c: &Value) -> Option<Value> {
    let reviews = c["reviews"]
        .as_array()?
        .iter()
        .map(|v| Some(v.as_str()?.to_lowercase()))
        .collect::<Option<Vec<_>>>()?;
    if reviews.is_empty() || reviews.iter().any(|r| r.trim().is_empty()) {
        return None;
    }
    let mut rules = Vec::new();
    for (category, patterns) in RULES {
        let frequency = reviews
            .iter()
            .filter(|r| {
                r.split([';', '\n', '!', '?'])
                    .flat_map(|s| s.split(". "))
                    .flat_map(|s| s.split(" but "))
                    .any(|clause| {
                        patterns.iter().any(|p| {
                            clause.split_once(p).is_some_and(|(prefix, _)| {
                                !prefix.split_whitespace().any(|w| {
                                    matches!(w, "no" | "without" | "neither" | "reject" | "avoid")
                                }) && !prefix.contains("did not find")
                            })
                        })
                    })
            })
            .count();
        rules.push(
            json!({"category":category,"frequency":frequency,"detector":{"containsAny":patterns}}),
        );
    }
    Some(json!({"ok":true,"review_threads":reviews.len(),"rules":rules}))
}

fn proof(c: &Value) -> Option<Value> {
    let head = c["head"].as_str()?.trim();
    if !matches!(head.len(), 40 | 64) || !head.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let input = format!(
        "{}{}",
        head,
        c["diff"].as_str().filter(|s| !s.trim().is_empty())?
    );
    let sig: String = crate::activation::sha256(input.as_bytes())[..12]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let p = &c["proof"];
    let cmd = p["cmd"].as_str()?;
    let reason = if p["tree_sig"].as_str()? != sig {
        "tree mismatch"
    } else if !matches!(
        cmd,
        "cargo test"
            | "cargo check"
            | "cargo clippy"
            | "pytest"
            | "npm test"
            | "go test"
            | "node --test"
            | "cargo test --offline --locked"
    ) {
        "unsupported verification command"
    } else if p["rc"].as_i64()? != 0 {
        "verification failed"
    } else if p["ts"].as_u64()? <= c["edited"].as_u64()? {
        "stale proof"
    } else {
        "fresh"
    };
    Some(json!({"ok":reason=="fresh","fresh":reason=="fresh","reason":reason,"current_sha":sig}))
}

fn critic(c: &Value) -> Option<Value> {
    let files = c["files"].as_object()?;
    let diff = c["diff"].as_str().filter(|s| !s.trim().is_empty())?;
    let mut findings = Vec::new();
    let mut checked = 0;
    for path in diff.lines().filter_map(|l| l.strip_prefix("+++ b/")) {
        let body = files.get(path)?.as_str()?;
        checked += 1;
        if body.contains('\u{2014}') {
            findings.push("no-em-dash");
        }
        if path.is_empty() {
            return None;
        }
        if matches!(path.rsplit('.').next(), Some("js" | "mjs" | "py"))
            && !c["syntax"][path].as_bool()?
        {
            findings.push("syntax");
        }
    }
    if checked == 0 {
        return None;
    }
    if let Some(brief) = c.get("brief") {
        if !brief.as_str()?.trim().is_empty() {
            let checks = c["done_when"].as_array()?;
            if checks.is_empty() {
                return None;
            }
            for check in checks {
                if !check.as_bool()? {
                    findings.push("done-when");
                }
            }
        }
    }
    Some(
        json!({"ok":findings.is_empty(),"filesChecked":checked,"blockingCount":findings.len(),"findings":findings}),
    )
}

fn claims(c: &Value) -> Option<Value> {
    let text = c
        .get("claim")
        .or_else(|| c.get("handoff"))?
        .as_str()?
        .to_lowercase();
    if text.trim().is_empty() {
        return None;
    }
    let mut bad = Vec::new();
    let mut checked = 0;
    if text.contains("verified:") || text.contains("passed") {
        checked += 1;
        if c.get("exit").or_else(|| c.get("rc"))?.as_i64()? != 0 {
            bad.push("unverified command");
        }
    }
    if !counts_match(&text, c)? {
        bad.push("test count");
    }
    for raw in c
        .get("claim")
        .or_else(|| c.get("handoff"))?
        .as_str()?
        .split_whitespace()
    {
        let Some((file, span)) = raw
            .trim_matches(['(', ')', '.', ',', ';', '\x60'])
            .rsplit_once(':')
        else {
            continue;
        };
        if !file.contains('.') {
            continue;
        }
        let (start, end) = span.split_once('-').unwrap_or((span, span));
        let (a, b) = (start.parse::<usize>().ok()?, end.parse::<usize>().ok()?);
        checked += 1;
        if a == 0 || a > b || b > c["files"][file].as_str()?.lines().count() {
            bad.push("line range");
        }
    }
    if let Some(symbols) = c.get("symbols") {
        for (symbol, path) in symbols.as_object()? {
            checked += 1;
            if !c["files"][path.as_str()?]
                .as_str()?
                .split(|ch: char| !ch.is_alphanumeric() && ch != '_')
                .any(|s| s == symbol && !s.is_empty())
            {
                bad.push("symbol");
            }
        }
    }
    (checked > 0).then(|| json!({"ok":bad.is_empty(),"findings":bad}))
}

fn tolerances(line: &str) -> Vec<(&str, f64)> {
    let parts: Vec<_> = line
        .split([' ', ',', '(', ')', ':', '=', '\t'])
        .filter(|s| !s.is_empty())
        .collect();
    parts
        .windows(2)
        .filter_map(|p| {
            let mut n = p[1].parse::<f64>().ok()?;
            match p[0] {
                "places" => n = -n,
                "atol" | "rtol" | "tol" | "tolerance" | "abs" | "rel" | "delta" | "epsilon" => (),
                _ => return None,
            }
            Some((p[0], n))
        })
        .collect()
}

// Keep literals opaque and preserve token boundaries when comparing formatted checks.
fn check_tokens(mut src: &str, python: bool, js: bool) -> Vec<&str> {
    let mut tokens = Vec::new();
    let mut gap = src;
    let js_breaks = ['\n', '\r', '\u{2028}', '\u{2029}'];
    let breaks = if js { &js_breaks[..] } else { &js_breaks[..1] };
    while !src.is_empty() {
        src = src.trim_start();
        let Some(c) = src.chars().next() else { break };
        if src.starts_with(if python { "#" } else { "//" }) {
            src = src.split_once(breaks).map_or("", |(_, tail)| tail);
            continue;
        }
        if let Some(mut rest) = src.strip_prefix("/*").filter(|_| !python) {
            let mut depth = 1;
            while depth > 0 && !rest.is_empty() {
                if let Some(tail) = rest.strip_prefix("/*").filter(|_| !js) {
                    depth += 1;
                    rest = tail;
                } else if let Some(tail) = rest.strip_prefix("*/") {
                    depth -= 1;
                    rest = tail;
                } else {
                    rest = &rest[rest.chars().next().unwrap().len_utf8()..];
                }
            }
            src = rest;
            continue;
        }
        let len = literal_len(src, python).unwrap_or_else(|| {
            if c.is_alphanumeric() || c == '_' {
                src.find(|c: char| !c.is_alphanumeric() && c != '_')
                    .unwrap_or(src.len())
            } else {
                c.len_utf8()
            }
        });
        // JS inserts a semicolon even when the line break is inside a comment.
        let skipped = &gap[..gap.len() - src.len()];
        if js && skipped.contains(breaks) && tokens.last() == Some(&"return") {
            tokens.pop();
            tokens.push("return\n");
        }
        tokens.push(&src[..len]);
        src = &src[len..];
        gap = src;
    }
    tokens
}

fn literal_len(src: &str, python: bool) -> Option<usize> {
    if let Some(raw) = src.strip_prefix("br").or_else(|| src.strip_prefix('r')) {
        let body = raw.trim_start_matches('#');
        if let Some(content) = body.strip_prefix('"') {
            let end = format!("\"{}", &raw[..raw.len() - body.len()]);
            return Some(
                content
                    .split_once(&end)
                    .map_or(src.len(), |(_, tail)| src.len() - tail.len()),
            );
        }
    }
    let quote = src.chars().next()?;
    if !matches!(quote, '"' | '\'') {
        return None;
    }
    let mut escaped = false;
    for (i, c) in src.char_indices().skip(1) {
        if !escaped && c == quote {
            return Some(i + 1);
        }
        if !python && quote == '\'' && !escaped && i > 1 && c != '\\' {
            return None; // Rust lifetime
        }
        escaped = !escaped && c == '\\';
    }
    (quote == '"').then_some(src.len())
}

fn call_end(tokens: &[&str], open: usize) -> usize {
    let close = match tokens[open] {
        "(" => ")",
        "[" => "]",
        "{" => "}",
        _ => unreachable!(),
    };
    let mut depth = 0;
    for (i, &token) in tokens.iter().enumerate().skip(open) {
        if token == tokens[open] {
            depth += 1;
        } else if token == close {
            depth -= 1;
            if depth == 0 {
                return i + 1;
            }
        }
    }
    tokens.len()
}

fn lost_check(before: &str, after: &str, python: bool, js: bool) -> bool {
    let sides = [before, after].map(|src| check_tokens(src, python, js));
    let mut counts = std::collections::HashMap::new();
    for (tokens, delta) in sides.iter().zip([1, -1]) {
        for (start, head) in tokens.windows(2).enumerate() {
            let (begin, end) = if head == ["expect", "("] {
                // Keep the receiver and chained matchers in the comparison.
                let begin = if start > 0 && tokens[start - 1] == "." {
                    tokens[..start]
                        .iter()
                        .rposition(|t| matches!(*t, ";" | "{" | "}"))
                        .map_or(0, |i| i + 1)
                } else {
                    let mut begin = start;
                    while begin > 0 && matches!(tokens[begin - 1], "await" | "return" | "return\n")
                    {
                        begin -= 1;
                    }
                    begin
                };
                let mut end = call_end(tokens, start + 1);
                while tokens.get(end) == Some(&".") && end + 1 < tokens.len() {
                    end += 2;
                    if tokens.get(end) == Some(&"(") {
                        end = call_end(tokens, end);
                    }
                }
                (begin, end)
            } else if head[1] == "!"
                && (head[0].starts_with("assert")
                    || matches!(
                        head[0],
                        "debug_assert" | "debug_assert_eq" | "debug_assert_ne"
                    ))
                && matches!(tokens.get(start + 2), Some(&("(" | "[" | "{")))
            {
                (start, call_end(tokens, start + 2))
            } else {
                continue;
            };
            *counts.entry(&tokens[begin..end]).or_insert(0) += delta;
        }
    }
    counts.values().any(|&n| n > 0)
}

pub(super) fn weakening(diff: &str) -> Option<&'static str> {
    let (mut python, mut js) = (false, true);
    let (mut before, mut after) = (String::new(), String::new());
    let mut assertions = std::collections::HashMap::<&str, i64>::new();
    let mut old = std::collections::HashMap::<_, std::collections::VecDeque<_>>::new();
    for line in diff.lines().chain(["@@"]) {
        if line.starts_with("@@") || line.starts_with("diff --git ") || line.starts_with("+++ ") {
            if lost_check(&before, &after, python, js)
                || assertions.values().any(|count| *count > 0)
            {
                return Some("removed_assertion");
            }
            if !line.starts_with("@@") {
                let path = line.split('\t').next().unwrap_or_default();
                js = matches!(
                    path.rsplit('.').next(),
                    Some("js" | "jsx" | "ts" | "tsx" | "mjs" | "cjs" | "mts" | "cts")
                );
                python = path.ends_with(".py") || path.ends_with(".pyi");
            }
            before.clear();
            after.clear();
            old.clear();
            assertions.clear();
            continue;
        }
        if let Some(context) = line.strip_prefix(' ') {
            before.push_str(context);
            before.push('\n');
            after.push_str(context);
            after.push('\n');
        }
        let Some(code) = line.strip_prefix(['+', '-']) else {
            continue;
        };
        let add = line.starts_with('+');
        let side = if add { &mut after } else { &mut before };
        side.push_str(code);
        side.push('\n');
        if add
            && ["xit(", "xdescribe(", "test.todo(", "it.todo(", "#[ignore]"]
                .iter()
                .any(|s| code.contains(s))
        {
            return Some("disabled_or_focused");
        }
        if code.contains("self.assert")
            || (code.trim_start().starts_with("assert")
                && !matches!(
                    check_tokens(code, python, js).as_slice(),
                    [_] | [_, "!", "(" | "[" | "{", ..] | [_, "!"]
                ))
        {
            *assertions.entry(code.trim()).or_default() += if add { -1 } else { 1 };
        }
        for (key, n) in tolerances(code) {
            let queue = old.entry(key).or_default();
            if !add {
                queue.push_back(n);
            } else if queue.pop_front().is_some_and(|before| n > before) {
                return Some("broadened_tolerance");
            }
        }
    }
    None
}

fn component(id: u16, c: &Value) -> Option<Value> {
    let leaf = |arg: &str| {
        let spec = find_engine(&id.to_string())?;
        Some(dispatch_leaf(spec, arg, engine_operational_meta(id)))
    };
    match id {
        191 => critic(c),
        471 => mine(c),
        483 => proof(c),
        484 => claims(c),
        679 => {
            let mut evidence = serde_json::Map::new();
            for key in ["episodes", "records", "episodic_db", "statev2_path"] {
                if let Some(value) = c.get(key) {
                    evidence.insert(key.into(), value.clone());
                }
            }
            leaf(&Value::Object(evidence).to_string()).filter(|result| result["ok"] == true)
        }
        485 => {
            let mut evidence = json!({"runs": c.get("runs")?});
            if let Some(items) = c.get("items") {
                evidence["items"] = items.clone();
            }
            leaf(&evidence.to_string()).filter(|result| result["ok"] == true)
        }
        472 => leaf(c["diff"].as_str().filter(|s| !s.trim().is_empty())?),
        372 => leaf(c["cmd"].as_str().filter(|s| !s.trim().is_empty())?),
        280 => leaf(c["query"].as_str()?),
        _ => None,
    }
}

fn span(raw: &str, prefix: char, offset: usize) -> Option<usize> {
    let raw = raw.strip_prefix(prefix)?;
    let (start, count) = raw.split_once(',').unwrap_or((raw, "1"));
    let count = count.parse::<usize>().ok()?;
    (start.parse::<usize>().ok()? == offset.checked_add(usize::from(count != 0))?).then_some(count)
}

type Patch<'a> = std::iter::Peekable<std::str::Lines<'a>>;

fn hunk(lines: &mut Patch<'_>, old: &mut usize, body: &mut Vec<String>) -> Option<()> {
    let header = lines.next()?.strip_prefix("@@ ")?.split_once(" @@")?.0;
    let (before, after) = header.split_once(' ')?;
    let mut removed = span(before, '-', *old)?;
    let mut added = span(after, '+', body.len())?;
    if removed == 0 && added == 0 {
        return None;
    }
    while removed != 0 || added != 0 {
        let line = lines.next()?;
        let text = line.strip_prefix([' ', '-', '+'])?;
        if !line.starts_with('+') {
            removed = removed.checked_sub(1)?;
            *old += 1;
        }
        if !line.starts_with('-') {
            added = added.checked_sub(1)?;
            body.push(text.to_owned());
        }
    }
    Some(())
}

// HEAD + diff authenticates only lines actually present in the patch.
// Require contiguous, complete postimages, including context and all cited files.
fn matches_snapshot(c: &Value) -> Option<()> {
    let files = c["files"].as_object()?;
    let mut seen = std::collections::HashSet::new();
    let mut lines = c["diff"].as_str()?.lines().peekable();
    while lines.peek().is_some() {
        let git = lines.next_if(|l| l.starts_with("diff --git "));
        if git.is_some() {
            lines.next_if(|l| l.starts_with("index "));
        }
        let before = lines.next_if(|l| l.starts_with("--- "));
        let path = lines.next()?.strip_prefix("+++ b/")?;
        if path.is_empty()
            || !seen.insert(path)
            || git.is_some_and(|l| l != format!("diff --git a/{path} b/{path}"))
            || before.is_some_and(|l| l != "--- /dev/null" && l != format!("--- a/{path}"))
        {
            return None;
        }
        let mut body = Vec::new();
        let mut old = 0;
        if lines.peek()?.starts_with("@@ ") {
            while lines.peek().is_some_and(|l| l.starts_with("@@ ")) {
                hunk(&mut lines, &mut old, &mut body)?;
            }
        } else if git.is_none() && before.is_none() {
            while let Some(line) = lines.next_if(|l| l.starts_with('+') && !l.starts_with("+++ ")) {
                body.push(line[1..].to_owned());
            }
            if body.is_empty() {
                return None;
            }
        } else {
            return None;
        }
        if (before == Some("--- /dev/null") && old != 0)
            || files
                .get(path)?
                .as_str()?
                .lines()
                .ne(body.iter().map(String::as_str))
        {
            return None;
        }
    }
    (!seen.is_empty() && seen.len() == files.len()).then_some(())
}

fn fusion(id: u16, c: &Value) -> Value {
    let mut steps = Vec::new();
    let mut missing = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    let mut failed = false;
    for &key in pipelines::components(id) {
        if !seen.insert(key) {
            continue;
        }
        if id == 721 && key == 191 && matches_snapshot(c).is_none() {
            missing.push(key);
            continue;
        }
        let mut input = c.clone();
        if let Some(overrides) = c.get("steps") {
            let Some(map) = overrides.as_object() else {
                missing.push(key);
                continue;
            };
            if let Some(step) = map.get(&key.to_string()) {
                let Some(fields) = step.as_object() else {
                    missing.push(key);
                    continue;
                };
                if fields
                    .iter()
                    .any(|(k, v)| c.get(k).is_some_and(|root| root != v))
                    || (id == 721 && fields.contains_key("diff"))
                {
                    missing.push(key);
                    continue;
                }
                if let Some(obj) = input.as_object_mut() {
                    obj.extend(fields.clone());
                }
            }
        }
        let Some(mut result) = component(key, &input) else {
            missing.push(key);
            continue;
        };
        if key == 280 {
            result = json!({"ok":result["ok"],"status":result["status"]});
        }
        failed |= result["ok"] != true;
        steps.push(json!({"id":key,"result":result}));
    }
    let complete = missing.is_empty() && !steps.is_empty();
    json!({"steps":steps,"missing":missing,"complete":complete,"ok":complete&&!failed})
}

pub(super) fn evaluate(spec: &EngineSpec, arg: &str, meta: EngineOperationalMeta) -> Value {
    let id = spec.id;
    let ctx = if id == 44 {
        Value::Null
    } else {
        serde_json::from_str::<Value>(arg).unwrap_or(Value::Null)
    };
    let mut result = match id {
        44 if arg.trim().is_empty() => json!({"ok":false,"complete":false}),
        44 => scan(arg),
        721..=770 => fusion(id, &ctx),
        _ => component(id, &ctx).unwrap_or_else(|| json!({"ok":false,"complete":false})),
    };
    if !meta.executable_in_dispatcher {
        let mut unavailable = dispatch_non_executable(spec, meta);
        unavailable["error"] = json!("Incomplete fusion: required components unavailable");
        unavailable
            .as_object_mut()
            .unwrap()
            .append(result.as_object_mut().unwrap());
        return unavailable;
    }
    let ok = result["ok"] == true;
    let incomplete = result["complete"] == false;
    result["id"] = json!(id);
    result["slug"] = json!(spec.slug);
    result["gen"] = json!(spec.gen);
    result["runtime"] = json!("rust-native");
    result["operational"] = meta.to_json();
    result["status"] = json!(if incomplete {
        "missing_input"
    } else if ok {
        "ok"
    } else {
        "violation"
    });
    result["verdict"] = json!(if incomplete {
        "unavailable"
    } else if ok {
        "pass"
    } else {
        "fail"
    });
    result
}

fn counts_match(text: &str, c: &Value) -> Option<bool> {
    let words: Vec<_> = text.split_whitespace().collect();
    for (i, w) in words.iter().enumerate() {
        if w.starts_with("passed") && i > 0 {
            let offset = if words[i - 1] == "tests" { 2 } else { 1 };
            if let Some(n) = i
                .checked_sub(offset)
                .and_then(|j| words[j].parse::<u64>().ok())
            {
                if c["tests_passed"].as_u64()? != n {
                    return Some(false);
                }
            }
        }
    }
    Some(true)
}
