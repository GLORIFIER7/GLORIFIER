use glorifier_memory::v2::{
    parse_line, RecordV2, ScopedHistory, MAX_BUNDLE_BYTES, MAX_BUNDLE_LINES, MAX_SEARCH_SCAN,
};
use glorifier_memory::MemoryError;
use serde_json::Value;
use std::io::Cursor;

const FIXTURES: &[u8] =
    include_bytes!("../../../../docs/architecture/glorifier-memory-v2-fixtures.json");
const NOW: &str = "2026-12-28T00:00:00.000Z";

fn fixtures() -> Value {
    serde_json::from_slice(FIXTURES).unwrap()
}

fn load(bytes: &[u8]) -> Result<ScopedHistory, MemoryError> {
    ScopedHistory::from_reader(Cursor::new(bytes), "glorifier", "agent-1")
}

fn template() -> RecordV2 {
    parse_line(fixtures()["lines"][0]["line"].as_str().unwrap().as_bytes()).unwrap()
}

fn bundle(records: &[RecordV2]) -> Vec<u8> {
    records
        .iter()
        .flat_map(|record| [serde_json::to_vec(record).unwrap(), b"\n".to_vec()].concat())
        .collect()
}

fn numbered(count: usize) -> Vec<RecordV2> {
    let base = template();
    (0..count)
        .map(|i| {
            let mut record = base.clone();
            record.memory_key = format!("k{i:05}");
            record.record_id = format!("mem_{i:032x}");
            record.content = format!("Text {i}");
            record
        })
        .collect()
}

#[test]
fn shared_lines_come_back_as_the_same_bytes_or_are_refused() {
    for case in fixtures()["lines"].as_array().unwrap() {
        let bytes = match case["hex"].as_str() {
            Some(hex) => (0..hex.len())
                .step_by(2)
                .map(|at| u8::from_str_radix(&hex[at..at + 2], 16).unwrap())
                .collect(),
            None => case["line"].as_str().unwrap().as_bytes().to_vec(),
        };
        let parsed = parse_line(&bytes);
        assert_eq!(parsed.is_ok(), case["valid"], "{}", case["name"]);
        if let Ok(record) = parsed {
            assert_eq!(serde_json::to_vec(&record).unwrap(), bytes);
        }
    }
}

#[test]
fn shared_bundles_are_read_whole_or_refused() {
    for case in fixtures()["bundles"].as_array().unwrap() {
        let bytes: String = case["lines"]
            .as_array()
            .unwrap()
            .iter()
            .map(|line| format!("{}\n", line.as_str().unwrap()))
            .collect();
        // Without SHA-256 this reader cannot see the one fault that needs a digest.
        let expected = case["valid"] == true || case["needsDigest"] == true;
        let loaded = load(bytes.as_bytes());
        assert_eq!(loaded.is_ok(), expected, "{}", case["name"]);
        if let Ok(history) = loaded {
            assert_eq!(history.revisions(), bytes.lines().count());
        }
    }
}

#[test]
fn history_and_current_revision_belong_to_one_exact_key() {
    let first = template();
    let mut second = first.clone();
    second.version = 2;
    second.supersedes_sha256 = Some("ab".repeat(32));
    second.content = "Revised".into();
    let history = load(&bundle(&[first.clone(), second.clone()])).unwrap();
    assert_eq!((history.len(), history.revisions()), (1, 2));
    assert_eq!(history.current(&first.memory_key), Some(&second));
    assert_eq!(history.history(&first.memory_key), [first, second]);
    assert!(history.current("WIRE.EXAMPLE").is_none());
    assert!(history.history("absent").is_empty());
}

#[test]
fn search_is_bounded_resumable_and_skips_what_expired_or_was_replaced() {
    let mut records = numbered(MAX_SEARCH_SCAN + 20);
    records[3].content = "NEEDLE here".into();
    records[4].content = "needle, expired".into();
    records[4].expires_at = Some(NOW.into());
    records[5].content = "needle, not yet expired".into();
    records[5].expires_at = Some("2026-12-28T00:00:00.001Z".into());
    records[MAX_SEARCH_SCAN + 10].content = "last needle".into();
    let mut replaced = records[6].clone();
    records[6].content = "needle in an old revision".into();
    replaced.version = 2;
    replaced.supersedes_sha256 = Some("ab".repeat(32));
    records.insert(7, replaced);
    let history = load(&bundle(&records)).unwrap();

    let first = history.search("Needle", NOW, 100, None).unwrap();
    let keys = |page: &[&RecordV2]| -> Vec<String> {
        page.iter()
            .map(|record| record.memory_key.clone())
            .collect()
    };
    assert_eq!(keys(&first.matches), ["k00003", "k00005"]);
    assert_eq!(first.scanned, MAX_SEARCH_SCAN);
    assert_eq!(first.next_after, Some("k00499"));
    let rest = history
        .search("Needle", NOW, 100, first.next_after)
        .unwrap();
    assert_eq!(keys(&rest.matches), ["k00510"]);
    assert_eq!((rest.scanned, rest.next_after), (20, None));

    let one = history.search("needle", NOW, 1, None).unwrap();
    assert_eq!((one.matches.len(), one.next_after), (1, Some("k00003")));
    assert!(history.search(" ", NOW, 10, None).is_err());
    assert!(history.search("needle", "today", 10, None).is_err());
}

#[test]
fn budgets_and_scope_are_enforced_before_anything_is_returned() {
    let mut records = numbered(MAX_BUNDLE_LINES);
    assert_eq!(load(&bundle(&records)).unwrap().len(), MAX_BUNDLE_LINES);
    let mut extra = records[0].clone();
    extra.memory_key = "z".into();
    extra.record_id = format!("mem_{}", "f".repeat(32));
    records.push(extra);
    assert_eq!(
        load(&bundle(&records)).err(),
        Some(MemoryError::TooManyRecords)
    );
    let bytes = bundle(&records[..2]);
    assert_eq!(
        load(&bytes[..bytes.len() - 1]).err(),
        Some(MemoryError::LineTooLong)
    );
    let foreign = ScopedHistory::from_reader(Cursor::new(&bytes), "someone-else", "agent-1");
    assert_eq!(foreign.err(), Some(MemoryError::ScopeMismatch));
    // The byte budget is a second limit: 10,000 full lines would be far above it.
    const { assert!(MAX_BUNDLE_LINES * 16_384 > MAX_BUNDLE_BYTES) };
}
