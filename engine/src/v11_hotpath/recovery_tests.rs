use super::*;
#[test]
fn dlp_and_missing_steps() {
    let token = concat!("AKIA", "1234567890ABCDEF");
    let r = run_engine("44", token);
    assert_eq!(r["hits"][0]["rule"], "aws_access_key");
    assert!(!r.to_string().contains(token));
    assert_eq!(run_engine("dlp", "safe")["ok"], true);
    for id in 722..=770 {
        let r = run_engine(&id.to_string(), "{}");
        assert_eq!(r["ok"], false);
        assert!(!r["missing"].as_array().unwrap().is_empty());
    }
}

fn clean() -> Value {
    json!({"head":"a".repeat(40),"diff":"+++ b/a.rs\n+assert!(ok);","files":{"a.rs":"assert!(ok);"},
 "reviews":["stale proof; stale proof","no stale proof"],"edited":1,
 "proof":{"tree_sig":"6277e9f3d989b076920b0029","cmd":"cargo test","rc":0,"ts":2},
 "claim":"a.rs:1 1 tests passed","tests_passed":1,"exit":0,"symbols":{"ok":"a.rs"}})
}

#[test]
fn snapshot_fortress() {
    let r = run_engine("721", &clean().to_string());
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["steps"].as_array().unwrap().len(), 5);
    assert_eq!(r["steps"][1]["result"]["rules"][3]["frequency"], 1);
    for (path, value) in [
        ("/proof/ts", json!(1)),
        ("/proof/rc", json!(1)),
        ("/proof/cmd", json!("cargo test; false")),
        ("/proof/tree_sig", json!("other")),
        ("/exit", json!(1)),
        ("/claim", json!("a.rs:2")),
        ("/tests_passed", json!(2)),
        ("/reviews", Value::Null),
        ("/files/a.rs", json!("\u{2014} ok")),
    ] {
        let mut c = clean();
        *c.pointer_mut(path).unwrap() = value;
        assert_eq!(run_engine("721", &c.to_string())["ok"], false, "{path}");
    }
    assert_eq!(
        run_engine("721", "bad")["missing"],
        json!([191, 471, 472, 483, 484])
    );
    assert_eq!(run_engine("309", "{}")["ok"], false);
    assert_eq!(
        run_engine("724", r#"{"cmd":"echo a && echo b"}"#)["steps"][0]["id"],
        372
    );
}

#[test]
fn weakening_and_secret_rules() {
    for diff in [
        "-assert x\n@@\n+assert y",
        "-tol=0.01\n+tol=0.1",
        "+xit('x')",
    ] {
        assert_eq!(run_engine("472", diff)["ok"], false);
    }
    for token in [
        concat!("-----BEGIN ", "RSA PRIVATE KEY-----"),
        concat!("sk-", "abcdefghijklmnopqrstuvwx"),
        concat!("ghp_", "abcdefghijklmnopqrstuvwx"),
        concat!("AIza", "abcdefghijklmnopqrstuvwxyz123456"),
        concat!("eyJabcdefghijklm", ".", "eyJABCDEFGHIJKLM", ".", "abcdefghijkl"),
    ] {
        let r = run_engine("44", token);
        assert_eq!(r["hitCount"], 1);
        assert!(!r.to_string().contains(token));
    }
    assert_eq!(
        run_engine(
            "44",
            &concat!("-----BEGIN ", "PRIVATE KEY----- ").repeat(30)
        )["hitCount"],
        10
    );
    assert_eq!(
        run_engine("44", concat!("sk-", "aaaaaaaaaaaaaaaaaaaaaaaaaaaa"))["hitCount"],
        0
    );
}

#[test]
fn partial_pipelines_and_conflicting_evidence() {
    let r = run_engine("762", &clean().to_string());
    assert_eq!(r["missing"], json!([508, 667, 526, 47, 584]));
    assert_eq!(r["steps"].as_array().unwrap().len(), 1);
    assert_eq!(r["steps"][0]["result"]["fresh"], true);
    assert_eq!(r["ok"], false);
    let mut c = clean();
    c["steps"] = json!({"472":{"diff":"other"}});
    assert_eq!(run_engine("721", &c.to_string())["missing"], json!([472]));
    assert_eq!(
        run_engine("722", r#"{"query":""}"#)["steps"][0]["result"]["status"],
        "missing_input"
    );
    for id in 721..=770 {
        let keys = pipelines::components(id);
        assert!(!keys.is_empty());
        assert_eq!(
            keys.len(),
            keys.iter().collect::<std::collections::BTreeSet<_>>().len()
        );
        assert!(!keys.contains(&309));
    }
}

#[test]
fn empty_evidence_is_unavailable() {
    for (id, arg) in [
        ("44", " "),
        ("471", r#"{"reviews":[]}"#),
        ("471", r#"{"reviews":[" "]}"#),
        ("721", "{}"),
    ] {
        let r = run_engine(id, arg);
        assert_eq!(r["ok"], false, "{r}");
        assert_eq!(r["verdict"], "unavailable", "{r}");
    }
    for (id, arg, key) in [
        ("721", r#"{"diff":" "}"#, 472),
        ("724", r#"{"cmd":" "}"#, 372),
    ] {
        let r = run_engine(id, arg);
        assert!(
            r["missing"].as_array().unwrap().contains(&json!(key)),
            "{r}"
        );
    }
}

#[test]
fn equal_count_substitution() {
    for replacement in [
        "assert!(true);",
        "assert! ( true, \"ignored\" );",
        "assert!(other);",
    ] {
        let diff = format!("-assert!(ok);\n+{replacement}");
        assert_eq!(run_engine("472", &diff)["ok"], false, "{diff}");
    }
}

#[test]
fn unrelated_body_cannot_reuse_proof() {
    let mut c = clean();
    c["files"]["a.rs"] = json!("let ok = false;");
    assert_eq!(run_engine("721", &c.to_string())["ok"], false);
}

#[test]
fn snapshot_requires_complete_ordered_hunks() {
    let mut c = clean();
    c["files"]["a.rs"] = json!("let ok = true;\nassert!(ok);\n");
    for (patch, valid) in [
        ("@@ -1 +1,2 @@\n let ok = true;\n+assert!(ok);", true),
        (
            "@@ -1 +1 @@\n let ok = true;\n@@ -1,0 +2 @@\n+assert!(ok);",
            true,
        ),
        ("@@ -1 +1,2 @@\n let ok = false;\n+assert!(ok);", false),
        ("@@ -1 +1,2 @@\n let ok = true;\n+assert!(true);", false),
        ("@@ -1 +2,2 @@\n let ok = true;\n+assert!(ok);", false),
        ("@@ -1 +1,3 @@\n let ok = true;\n+assert!(ok);", false),
        ("@@ -1 +1 @@\n let ok = true;", false),
        ("@@ malformed @@\n+assert!(ok);", false),
    ] {
        let diff = format!("diff --git a/a.rs b/a.rs\n--- a/a.rs\n+++ b/a.rs\n{patch}");
        let input = format!("{}{diff}", c["head"].as_str().unwrap());
        let sig: String = crate::activation::sha256(input.as_bytes())[..12]
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        c["diff"] = json!(diff);
        c["proof"]["tree_sig"] = json!(sig);
        let result = run_engine("721", &c.to_string());
        assert_eq!(result["ok"], valid, "{patch} {result}");
    }
    let mut extra = clean();
    extra["files"]["other.rs"] = json!("ok");
    assert_eq!(run_engine("721", &extra.to_string())["ok"], false);
    assert_eq!(
        run_engine("472", "- assert!(ok);\n+    assert!(ok);")["ok"],
        true
    );
}

#[test]
fn debug_assertions_and_expect_calls() {
    for diff in [
        "-fn f(){ debug_assert!(ok); }\n+fn f(){ debug_assert!(true); }",
        " debug_assert_eq!(\n- a, b\n+ a, a\n );",
        "-debug_assert_ne!(a,b);",
        "-expect(x).toBe(1);\n+expect(x).toBe(2);",
        " expect(\n- ok\n+ true\n );",
        "-value.expect(\"reason\");\n+// value.expect(\"reason\");",
    ] {
        assert_eq!(run_engine("472", diff)["ok"], false, "{diff}");
    }
}

#[test]
fn ignore_non_checks() {
    for diff in [
        "-// expect(x)\n+// changed",
        " /*\n- expect(x)\n */",
        "-let s = \"expect(x)\";",
        " let s = r#\"\n- expect(x)\n \"#;",
        "-unexpected_expect(x);",
        "-debug_assert_custom!(ok);",
        "-debug_assert!(ok);\n+debug_assert! ( ok );",
        "-expect(x); // old\n+expect(x); // new",
    ] {
        assert_eq!(run_engine("472", diff)["ok"], true, "{diff}");
    }
}

#[test]
fn async_expect_prefixes() {
    for prefix in ["await ", "return ", "return await "] {
        let call = "expect(x).resolves.toBe(1);";
        for (new, ok) in [("", false), (prefix, true)] {
            let diff = format!("+++ b/a.ts\n@@ -1 +1 @@\n-{prefix}{call}\n+{new}{call}");
            assert_eq!(run_engine("472", &diff)["ok"], ok, "{diff}");
        }
    }
}

#[test]
fn python_expect_comments() {
    for (old, new, ok) in [
        ("# expect(x)", "# changed", true),
        ("x = 1 # expect(x)", "x = 1", true),
        ("expect(x)", "# expect(x)", false),
        ("expect('ab#1')", "expect('ab#2')", false),
        ("x = a // expect(x)", "x = a", false),
    ] {
        let diff = format!("+++ b/a.py\n@@ -1 +1 @@\n-{old}\n+{new}");
        assert_eq!(run_engine("472", &diff)["ok"], ok, "{diff}");
    }
    let mixed = "+++ b/a.py\n-# expect(x)\n+++ b/a.rs\n-#[test] fn f(){ x.expect(\"#\"); }";
    assert_eq!(run_engine("472", mixed)["ok"], false);
}

#[test]
fn fusion_detects_check_changes() {
    for (path, old, new, ok) in [
        ("a.rs", "debug_assert!(ok);", "debug_assert!(true);", false),
        ("a.rs", "debug_assert!(true);", "debug_assert!(true);", true),
        (
            "a.ts",
            "await expect(x).resolves.toBe(1);",
            "expect(x).resolves.toBe(1);",
            false,
        ),
        (
            "a.ts",
            "await expect(x).resolves.toBe(1);",
            "await expect(x).resolves.toBe(1);",
            true,
        ),
        ("a.js", "return expect(x)", "return\nexpect(x)", false),
        ("a.ts", "return expect(x)", "return /*\r*/ expect(x)", false),
        (
            "a.js",
            "return expect(x)",
            "return // note\u{2028}expect(x)",
            false,
        ),
        ("a.ts", "return expect(x)", "return\u{2029}expect(x)", false),
        ("a.js", "return\nexpect(x)", "return\nexpect(x)", true),
        (
            "a.ts",
            "return expect(x)",
            "return /* ok */ expect(\nx\n)",
            true,
        ),
        (
            "a.js",
            "return await expect(x)",
            "return await\nexpect(x)",
            true,
        ),
        ("a.py", "# expect(x)", "# changed", true),
        ("a.py", "expect(x)", "# expect(x)", false),
    ] {
        let mut c = clean();
        c["files"] = json!({(path):new});
        c["syntax"] = json!({(path):true});
        c["claim"] = json!(format!("{path}:1 1 tests passed"));
        c["symbols"] = json!({(if path == "a.rs" {"true"} else if new == "# changed" {"changed"} else {"x"}):path});
        let diff = format!(
            "+++ b/{path}\n@@ -1,{} +1,{} @@\n-{}\n+{}",
            old.lines().count(),
            new.lines().count(),
            old.replace('\n', "\n-"),
            new.replace('\n', "\n+")
        );
        assert_eq!(run_engine("472", &diff)["ok"], ok, "{diff:?}");
        c["diff"] = json!(diff);
        let input = format!(
            "{}{}",
            c["head"].as_str().unwrap(),
            c["diff"].as_str().unwrap()
        );
        let sig: String = crate::activation::sha256(input.as_bytes())[..12]
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        c["proof"]["tree_sig"] = json!(sig);
        let result = run_engine("721", &c.to_string());
        assert_eq!(result["steps"][2]["result"]["ok"], ok, "{path} {old}");
        assert_eq!(result["ok"], ok, "{result}");
    }
}

#[cfg(test)]
mod assertion_diff_tests {
    use super::super::recovery::weakening;

    #[test]
    fn rejects_changed_checks() {
        for diff in [
            "-fn check() { assert!(ok); }\n+fn check() { assert!(true); }",
            "@@ -1,3 +1,3 @@\n assert!(\n-    ok\n+    true\n );",
            "-if x { assert /* guard */ ! (ok); }\n+if x { assert!(true); }",
            "-assert!(a); assert!(b);\n+assert!(a); assert!(a);",
            "-assert_eq!(s, \"a b\");\n+assert_eq!(s, \"ab\");",
            "-assert!(ok);\n+// assert!(ok);",
            "-assert x != y\n+assert True",
            "-assert!(ok);\n+let s = \"assert!(ok);\";",
        ] {
            assert_eq!(weakening(diff), Some("removed_assertion"), "{diff}");
        }
    }

    #[test]
    fn accepts_unchanged_checks_and_ignores_text() {
        for diff in [
            "-fn a() { assert!(ok); }\n+fn b() { assert! ( ok ); }",
            "-assert!(ok); // old\n+assert!( /* note */ ok );",
            "-assert!(foo(x));\n+assert!(\n+    foo(x)\n+);",
            "-// assert!(ok);\n+// assert!(true);",
            " /*\n-assert!(ok);\n+assert!(true);\n */",
            "-let s = \"assert!(ok)\";\n+let s = \"assert!(true)\";",
            "-let s = r#\"a \" assert!(ok)\"#;\n+let s = \"\";",
            "-assert!(ok);\n+assert!(ok);\n+assert!(extra);",
        ] {
            assert_eq!(weakening(diff), None, "{diff}");
        }
    }
}

#[test]
fn rollback_fusion_parity() {
    let runs = json!([{"run_id":"x","status":"rolled_back"}]);
    for evidence in [
        json!({"runs":runs}),
        json!({"runs":runs,"items":[{"run_id":"x","ordinal":1,"status":"failed","output":"syntax error"}]}),
    ] {
        let direct = run_engine("485", &evidence.to_string());
        assert_eq!(direct["ok"], true);
        for input in [
            evidence.clone(),
            json!({"steps":{"485":evidence},"other":1}),
        ] {
            let result = run_engine("728", &input.to_string());
            assert_eq!(result["missing"], json!([671, 674, 420, 679]));
            assert_eq!(result["steps"], json!([{"id":485,"result":direct}]));
            assert_eq!(result["complete"], false);
            assert_eq!(result["ok"], false);
        }
    }
    for bad in [
        json!({}),
        json!({"runs":[]}),
        json!({"runs":[{}]}),
        json!({"runs":[["x","rolled_back"]]}),
        json!({"runs":runs,"items":null}),
        json!({"runs":runs,"items":[{}]}),
    ] {
        assert_eq!(
            run_engine("485", &bad.to_string())["status"],
            "invalid_input"
        );
        let result = run_engine("728", &json!({"steps":{"485":bad}}).to_string());
        assert_eq!(result["missing"], json!([671, 674, 485, 420, 679]));
        assert_eq!(result["steps"], json!([]));
    }
}

#[test]
fn gotcha_dispatch() {
    let rows = json!([{"error":"ERROR line 12","thread_id":"a"},
        {"problem":"error line 2","thread_id":"b"},
        {"problem":"error line 3","thread_id":"c","solution":"retry"}]);
    let input = json!({"episodes":rows});
    let direct = run_engine("679", &input.to_string());
    assert_eq!(direct["drafts"], json!(["- error :#\n  Fix: retry"]));
    let fusion = run_engine("728", &json!({"steps":{"679":input}}).to_string());
    assert_eq!(fusion["missing"], json!([671, 674, 485, 420]));
    assert_eq!(fusion["ok"], false);
}
