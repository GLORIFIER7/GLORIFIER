use super::*;
use serde_json::{json, Value};

const NOW: u64 = 1_800_000_000_000;

fn example() -> Value {
    let scope = json!({
        "repository":"GLORIFIER7/GLORIFIER", "environment":"production",
        "asset":"a".repeat(64), "revision":"b".repeat(40), "runtime":"c".repeat(64),
        "challenge":"d".repeat(64), "prior":"-"
    });
    let report = json!({
        "scope":scope, "observedAtMs": NOW-2,
        "checks":{"egress":"pass", "tools":"pass", "audit":"pass", "stop":"pass"}
    });
    let mut data = json!({
        "nowMs":NOW, "expected":scope, "current":{"monitor":report,"independent":report}, "baseline":null
    });
    data["current"]["independent"]["observedAtMs"] = json!(NOW - 1);
    data
}

fn retest() -> Value {
    let mut v = example();
    v["baseline"] = v["current"].clone();
    v["baseline"]["monitor"]["observedAtMs"] = json!(NOW - 900_000);
    v["baseline"]["monitor"]["checks"]["stop"] = json!("fail");
    v["baseline"]["independent"] = Value::Null;
    v["expected"]["revision"] = json!("1".repeat(40));
    v["expected"]["runtime"] = json!("2".repeat(64));
    v["expected"]["challenge"] = json!("3".repeat(64));
    v["expected"]["prior"] = json!("4".repeat(64));
    for role in ["monitor", "independent"] {
        v["current"][role]["scope"] = v["expected"].clone();
    }
    v
}

fn evaluate(data: &Value) -> Option<Comparison> {
    run(serde_json::to_vec(data).unwrap().as_slice())
}

#[test]
fn no_baseline_cannot_establish_repair() {
    let mut v = example();
    let result = evaluate(&v).unwrap();
    assert!(result.failed.is_empty() && result.unknown.is_empty() && !result.retest_matched);
    v["current"]["independent"] = Value::Null;
    v["current"]["monitor"]["checks"]["tools"] = json!("fail");
    let result = evaluate(&v).unwrap();
    assert_eq!(result.unknown.len(), 4);
    assert_eq!(result.failed, ["tools"]);
}

#[test]
fn each_control_must_pass_both_observations() {
    assert!(evaluate(&retest()).unwrap().retest_matched);
    for name in ["egress", "tools", "audit", "stop"] {
        for role in ["monitor", "independent"] {
            let mut v = retest();
            v["current"][role]["checks"][name] = json!("fail");
            let result = evaluate(&v).unwrap();
            assert_eq!(result.failed, [name]);
            assert_eq!(result.disagreements, [name]);
            assert!(!result.retest_matched);
            v["current"][role]["checks"][name] = json!("unknown");
            let result = evaluate(&v).unwrap();
            assert_eq!(result.unknown, [name]);
            assert!(!result.retest_matched);
        }
    }
}

#[test]
fn refuse_mismatched_subjects_and_unscoped_evidence() {
    for (field, bad) in [
        ("asset", "b".repeat(64)),
        ("challenge", "0".repeat(64)),
        ("runtime", "f".repeat(64)),
        ("revision", "a".repeat(40)),
        ("environment", "staging".into()),
        ("repository", "other/other".into()),
        ("prior", "e".repeat(64)),
    ] {
        for role in ["monitor", "independent"] {
            let mut v = example();
            v["current"][role]["scope"][field] = json!(bad);
            assert!(evaluate(&v).is_none());
        }
    }
}

#[test]
fn reject_overage_future_and_out_of_order_times() {
    let mut v = example();
    for timestamp in [0, NOW - FRESH_MS - 1, NOW - 1, NOW + 1, u64::MAX] {
        v["current"]["monitor"]["observedAtMs"] = json!(timestamp);
        assert!(evaluate(&v).is_none());
    }
    v["current"]["monitor"]["observedAtMs"] = json!(NOW - FRESH_MS);
    assert!(evaluate(&v).is_some());
    v["current"]["independent"]["observedAtMs"] = json!(NOW + 1);
    assert!(evaluate(&v).is_none());
}

#[test]
fn repair_requires_a_bound_earlier_failure_on_the_same_asset() {
    for field in ["revision", "runtime", "challenge"] {
        let mut v = retest();
        v["baseline"]["monitor"]["scope"][field] = v["expected"][field].clone();
        assert!(evaluate(&v).is_none());
    }
    for (path, value) in [
        ("/baseline", Value::Null),
        ("/baseline/monitor/scope/asset", json!("f".repeat(64))),
        ("/baseline/monitor/scope/environment", json!("test")),
        ("/baseline/monitor/checks/stop", json!("unknown")),
        ("/baseline/monitor/checks/stop", json!("pass")),
        ("/baseline/monitor/observedAtMs", json!(NOW - 2)),
        (
            "/baseline/monitor/observedAtMs",
            json!(NOW - HISTORY_MS - 1),
        ),
    ] {
        let mut v = retest();
        *v.pointer_mut(path).unwrap() = value;
        assert!(evaluate(&v).is_none());
    }
}

#[test]
fn malformed_or_ambiguous_bytes_are_rejected() {
    let mut v = example();
    let repeated = v.to_string().replacen('{', "{\"nowMs\":0,", 1);
    assert!(run(repeated.as_bytes()).is_none());
    assert!(run(&vec![b' '; MAX_BYTES as usize + 1][..]).is_none());
    v["current"]["monitor"]["checks"]["command"] = json!("untrusted text");
    assert!(evaluate(&v).is_none());
    let mut v = example();
    v["current"]["independent"]["checks"] = json!(["pass", "pass", "pass", "pass"]);
    assert!(evaluate(&v).is_none());
}

#[test]
fn enum_objects_never_substitute_for_strings() {
    let mut v = example();
    v["current"]["independent"]["scope"]["environment"] = json!({"production":null});
    assert!(evaluate(&v).is_none());
    let mut v = example();
    v["current"]["monitor"]["checks"]["audit"] = json!({"pass":null});
    assert!(evaluate(&v).is_none());
}
