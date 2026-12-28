use glorifier_memory::{
    parse_record, validate_scoped_count, MemoryError, ScopedMemoryIndex, MAX_INPUT_BYTES,
    MAX_LINE_BYTES, MAX_RECORDS,
};
use serde_json::{json, Value};
use std::io::{self, BufReader, Cursor, Read};

const FIXTURES: &[u8] =
    include_bytes!("../../../../docs/architecture/glorifier-memory-v1-fixtures.json");

const WIRE: &[u8] =
    include_bytes!("../../../../docs/architecture/glorifier-memory-v1-wire-fixtures.json");

fn record(key: &str) -> Value {
    json!({
        "tenantId": "glorifier",
        "subjectId": "agent-1",
        "memoryKey": key,
        "category": "fact",
        "content": "Memory — ສະບາຍດີ",
        "sourceRef": "docs/SECURITY.md",
        "status": "NOT VERIFIED",
        "version": 1,
        "createdAt": "2026-11-23T10:00:00.000Z",
        "updatedAt": "2026-11-23T10:00:00.000Z"
    })
}

fn parse(value: &Value) -> Result<glorifier_memory::MemoryRecord, MemoryError> {
    parse_record(&serde_json::to_vec(value).unwrap())
}

fn jsonl(values: impl IntoIterator<Item = Value>) -> Vec<u8> {
    let mut bytes = Vec::new();
    for value in values {
        serde_json::to_writer(&mut bytes, &value).unwrap();
        bytes.push(b'\n');
    }
    bytes
}

fn load(bytes: &[u8]) -> Result<ScopedMemoryIndex, MemoryError> {
    let indexed = ScopedMemoryIndex::from_reader(Cursor::new(bytes), "glorifier", "agent-1");
    let counted = validate_scoped_count(Cursor::new(bytes), "glorifier", "agent-1");
    assert_eq!(
        counted,
        indexed
            .as_ref()
            .map(|index| index.len())
            .map_err(Clone::clone)
    );
    indexed
}

#[test]
fn shared_fixture_parity() {
    let fixtures: Value = serde_json::from_slice(FIXTURES).unwrap();
    assert_eq!(fixtures["version"], 1);
    for case in fixtures["cases"].as_array().unwrap() {
        let parsed = parse(&case["record"]);
        assert_eq!(
            parsed.is_ok(),
            case["valid"].as_bool().unwrap(),
            "fixture {}",
            case["name"]
        );
        if let Ok(record) = parsed {
            let mut normalized = case["record"].clone();
            normalized["version"] = json!(record.version());
            assert_eq!(serde_json::to_value(record).unwrap(), normalized);
        }
    }
}

fn hex(value: &str) -> Vec<u8> {
    let digits = value.as_bytes();
    assert!(digits.len().is_multiple_of(2));
    digits
        .chunks(2)
        .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
        .collect()
}

#[test]
fn shared_raw_lines_get_the_same_verdict_as_the_other_languages() {
    let wire: Value = serde_json::from_slice(WIRE).unwrap();
    for case in wire["lines"].as_array().unwrap() {
        let mut bytes = match case["hex"].as_str() {
            Some(encoded) => hex(encoded),
            None => case["line"].as_str().unwrap().as_bytes().to_vec(),
        };
        bytes.push(b'\n');
        let loaded = load(&bytes).map(|index| index.len());
        assert_eq!(loaded == Ok(1), case["valid"], "{}", case["name"]);
    }
}

#[test]
fn text_any_reader_would_trim_to_nothing_is_refused() {
    let wire: Value = serde_json::from_slice(WIRE).unwrap();
    let mut value: Value = serde_json::from_str(wire["template"].as_str().unwrap()).unwrap();
    for field in ["content", "sourceRef"] {
        let original = value[field].clone();
        for blank in wire["blankText"].as_array().unwrap() {
            value[field] = blank.clone();
            assert_eq!(parse(&value).err(), Some(MemoryError::InvalidField(field)));
            let blank = blank.as_str().unwrap();
            value[field] = json!(format!("{blank}x{blank}"));
            assert_eq!(
                serde_json::to_value(parse(&value).unwrap()).unwrap(),
                value,
                "{field} {blank:?}"
            );
        }
        for visible in wire["visibleText"].as_array().unwrap() {
            value[field] = visible.clone();
            assert!(parse(&value).is_ok(), "{field} {visible:?}");
        }
        value[field] = original;
    }
}

#[test]
fn preserves_utf8_and_enforces_byte_limits() {
    let mut value = record("unicode");
    value["content"] = json!(format!("{}aa", "界".repeat(2730)));
    value["sourceRef"] = json!("é".repeat(512));
    let parsed = parse(&value).unwrap();
    // String lengths are UTF-8 byte counts in Rust.
    assert_eq!(parsed.content().len(), 8192);
    assert_eq!(parsed.source_ref().len(), 1024);
    assert_eq!(parsed.content(), value["content"].as_str().unwrap());
    assert_eq!(parsed.source_ref(), value["sourceRef"].as_str().unwrap());
    value["content"] = json!("界".repeat(2731));
    assert_eq!(
        parse(&value).err(),
        Some(MemoryError::InvalidField("content"))
    );
    value["content"] = json!("ok");
    value["sourceRef"] = json!("é".repeat(513));
    assert_eq!(
        parse(&value).err(),
        Some(MemoryError::InvalidField("sourceRef"))
    );
}

#[test]
fn refuses_blank_nul_or_wrong_type_text() {
    for field in ["content", "sourceRef"] {
        for bad in [
            json!(""),
            json!(" \t\n"),
            json!("\u{feff}"),
            json!("\u{0085}"),
            json!("x\0y"),
            json!(7),
            json!(null),
        ] {
            let mut value = record("text");
            value[field] = bad;
            assert!(parse(&value).is_err(), "{field}");
        }
    }
}

#[test]
fn identifiers_are_bounded_and_ascii() {
    for field in ["tenantId", "subjectId", "memoryKey"] {
        for bad in ["", "../x", "x/y", "é", "x\n", "-x", "x y", "x\0"] {
            let mut value = record("identifiers");
            value[field] = json!(bad);
            assert_eq!(parse(&value).err(), Some(MemoryError::InvalidField(field)));
        }
        let mut value = record("identifiers");
        value[field] = json!("a".repeat(128));
        assert!(parse(&value).is_ok());
        value[field] = json!("a".repeat(129));
        assert!(parse(&value).is_err());
    }
}

#[test]
fn numeric_versions_are_safe_integers() {
    for valid in ["1", "1.0", "1e0", "9007199254740991", "9007199254740991.0"] {
        let mut value = record("version");
        value["version"] = serde_json::from_str(valid).unwrap();
        assert!(parse(&value).is_ok(), "{valid}");
    }
    for bad in ["0", "-1", "1.5", "9007199254740992", "true", "\"1\""] {
        let mut value = record("version");
        value["version"] = serde_json::from_str(bad).unwrap();
        assert!(parse(&value).is_err(), "{bad}");
    }
}

#[test]
fn calendar_and_utc_milliseconds_are_checked() {
    let mut value = record("time");
    for valid in [
        "0001-01-01T00:00:00.000Z",
        "2000-02-29T23:59:59.999Z",
        "9999-12-31T23:59:59.999Z",
    ] {
        value["createdAt"] = json!(valid);
        assert!(parse(&value).is_ok(), "{valid}");
    }
    for invalid in [
        "0000-01-01T00:00:00.000Z",
        "1900-02-29T00:00:00.000Z",
        "2026-04-31T00:00:00.000Z",
        "2026-00-01T00:00:00.000Z",
        "2026-01-00T00:00:00.000Z",
        "2026-01-01T24:00:00.000Z",
        "2026-01-01T00:60:00.000Z",
        "2026-01-01T00:00:60.000Z",
        "2026-01-01T00:00:00Z",
        "2026-01-01T00:00:00.000+00:00",
        "2026-01-01T00:00:00.000z",
        "2026-01-01T00:00:00.000Z\n",
    ] {
        value["createdAt"] = json!(invalid);
        assert_eq!(
            parse(&value).err(),
            Some(MemoryError::InvalidField("createdAt")),
            "{invalid}"
        );
    }
}

#[test]
fn gregorian_february_boundaries_over_a_full_400_year_cycle() {
    // Enumerate leap years independently of the parser's divisibility predicate.
    // 1900 is excluded by the start; 2000 is a leap year, 2100/2200 are not.
    let leap_years: Vec<_> = (1904..2300)
        .step_by(4)
        .filter(|year| ![2100, 2200].contains(year))
        .collect();
    assert_eq!(leap_years.len(), 97);

    let mut value = record("calendar-cycle");
    for year in 1900..2300 {
        for day in [28, 29, 30] {
            let timestamp = format!("{year}-02-{day:02}T00:00:00.000Z");
            value["createdAt"] = json!(timestamp);
            let expected = day == 28 || (day == 29 && leap_years.contains(&year));
            let result = parse(&value);
            if expected {
                assert!(result.is_ok(), "{year}-02-{day:02}");
            } else {
                assert_eq!(
                    result.err(),
                    Some(MemoryError::InvalidField("createdAt")),
                    "{year}-02-{day:02}",
                );
            }
        }
    }
}

#[test]
fn json_object_prefix_accepts_only_json_whitespace() {
    let encoded = serde_json::to_string(&record("json-prefix")).unwrap();
    for prefix in ["", " ", "\t", "\r", "\n", " \r\n\t "] {
        assert!(parse_record(format!("{prefix}{encoded}").as_bytes()).is_ok());
    }
    for prefix in [
        "\x0b", "\x0c", "\0", "\u{0085}", "\u{00a0}", "\u{2009}", "\u{feff}",
    ] {
        assert_eq!(
            parse_record(format!("{prefix}{encoded}").as_bytes()).err(),
            Some(MemoryError::InvalidJson),
        );
    }
}

#[test]
fn raw_duplicate_unknown_missing_and_invalid_json_are_refused() {
    let original = serde_json::to_string(&record("raw")).unwrap();
    let prefix = original.strip_suffix('}').unwrap();
    for duplicate in [
        r#","tenantId":"glorifier"}"#,
        r#","\u0074enantId":"glorifier"}"#,
    ] {
        let value = format!("{prefix}{duplicate}");
        assert_eq!(
            parse_record(value.as_bytes()).err(),
            Some(MemoryError::InvalidJson)
        );
    }
    let mut unknown = record("unknown");
    unknown["executeAction"] = json!("yes");
    assert_eq!(parse(&unknown).err(), Some(MemoryError::InvalidJson));
    unknown.as_object_mut().unwrap().remove("executeAction");
    unknown.as_object_mut().unwrap().remove("sourceRef");
    assert_eq!(parse(&unknown).err(), Some(MemoryError::InvalidJson));
    for raw in [&b"null"[..], &b"[]"[..], &b"{"[..], &b"\xff"[..]] {
        assert_eq!(parse_record(raw).err(), Some(MemoryError::InvalidJson));
    }
    // A serde struct can otherwise accept an array in field order.
    let sequence = json!([
        "glorifier",
        "agent-1",
        "raw",
        "fact",
        "Memory",
        "docs/SECURITY.md",
        "NOT VERIFIED",
        1,
        "2026-11-23T10:00:00.000Z",
        "2026-11-23T10:00:00.000Z"
    ]);
    assert_eq!(parse(&sequence).err(), Some(MemoryError::InvalidJson));
    let mut invalid = record("raw");
    invalid["status"] = json!("VERIFIED");
    assert_eq!(
        parse(&invalid).err(),
        Some(MemoryError::InvalidField("status"))
    );
}

#[test]
fn exact_lookup_is_case_sensitive_and_returns_unchanged_record() {
    let bytes = jsonl([record("Key"), record("key")]);
    let index = load(&bytes).unwrap();
    assert_eq!(index.len(), 2);
    assert!(!index.is_empty());
    assert_eq!(index.tenant_id(), "glorifier");
    assert_eq!(index.subject_id(), "agent-1");
    let found = index.get("Key").unwrap();
    assert_eq!(found.memory_key(), "Key");
    assert_eq!(found.status(), "NOT VERIFIED");
    assert_eq!(found.content(), "Memory — ສະບາຍດີ");
    assert_eq!(found.tenant_id(), "glorifier");
    assert_eq!(found.subject_id(), "agent-1");
    assert_eq!(found.category(), "fact");
    assert_eq!(found.created_at(), "2026-11-23T10:00:00.000Z");
    assert_eq!(found.updated_at(), "2026-11-23T10:00:00.000Z");
    assert!(index.get("KEY").is_none());
}

#[test]
fn scope_mismatch_and_duplicate_are_all_or_nothing() {
    for field in ["tenantId", "subjectId"] {
        let mut foreign = record("foreign");
        foreign[field] = json!("different");
        let bytes = jsonl([record("first"), foreign]);
        assert_eq!(load(&bytes).err(), Some(MemoryError::ScopeMismatch));
    }
    let bytes = jsonl([record("same"), record("same")]);
    assert_eq!(load(&bytes).err(), Some(MemoryError::DuplicateKey));
    let mut different = record("same");
    different["version"] = json!(2);
    let bytes = jsonl([record("same"), different]);
    assert_eq!(load(&bytes).err(), Some(MemoryError::DuplicateKey));
    let mut bytes = jsonl([record("first")]);
    bytes.extend_from_slice(b"invalid\n");
    assert_eq!(load(&bytes).err(), Some(MemoryError::InvalidJson));
    assert_eq!(
        ScopedMemoryIndex::from_reader(Cursor::new(b""), "../bad", "agent-1").err(),
        Some(MemoryError::InvalidField("tenantId"))
    );
}

#[test]
fn raw_line_limit_counts_newline_and_blank_lines() {
    let mut line = serde_json::to_vec(&record("bounded")).unwrap();
    line.resize(MAX_LINE_BYTES - 1, b' ');
    line.push(b'\n');
    assert_eq!(load(&line).unwrap().len(), 1);
    line.insert(line.len() - 1, b' ');
    assert_eq!(load(&line).err(), Some(MemoryError::LineTooLong));
    assert_eq!(
        load(&vec![b' '; MAX_LINE_BYTES + 1]).err(),
        Some(MemoryError::LineTooLong)
    );
    assert!(load(b" \t\r\n").unwrap().is_empty());

    let eof = serde_json::to_vec(&record("no-newline")).unwrap();
    assert_eq!(load(&eof).unwrap().len(), 1);
    let mut crlf = eof;
    crlf.extend_from_slice(b"\r\n");
    assert_eq!(load(&crlf).unwrap().len(), 1);
}

#[test]
fn total_bytes_and_record_count_are_bounded() {
    let mut blanks = vec![b' '; MAX_INPUT_BYTES];
    let (lines, remainder) = blanks.as_chunks_mut::<MAX_LINE_BYTES>();
    assert!(remainder.is_empty());
    for line in lines {
        line[MAX_LINE_BYTES - 1] = b'\n';
    }
    assert!(load(&blanks).unwrap().is_empty());
    blanks.push(b'\n');
    assert_eq!(load(&blanks).err(), Some(MemoryError::InputTooLarge));

    let records = (0..MAX_RECORDS).map(|i| record(&format!("key-{i}")));
    let mut bytes = jsonl(records);
    assert_eq!(load(&bytes).unwrap().len(), MAX_RECORDS);
    bytes.extend(jsonl([record("overflow")]));
    assert_eq!(load(&bytes).err(), Some(MemoryError::TooManyRecords));
}

#[test]
fn read_errors_do_not_return_partial_results() {
    struct Broken;
    impl Read for Broken {
        fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
            Err(io::Error::other("private detail"))
        }
    }
    let prefix = Cursor::new(jsonl([record("first")]));
    let input = BufReader::new(prefix.chain(Broken));
    let result = ScopedMemoryIndex::from_reader(input, "glorifier", "agent-1");
    let error = result.err().unwrap();
    assert_eq!(error, MemoryError::Io(io::ErrorKind::Other));
    assert!(!error.to_string().contains("private detail"));
    let prefix = Cursor::new(jsonl([record("first")]));
    let count_error =
        validate_scoped_count(BufReader::new(prefix.chain(Broken)), "glorifier", "agent-1")
            .unwrap_err();
    assert_eq!(count_error, error);
}

#[test]
fn streaming_count_matches_index_for_valid_and_invalid_exports() {
    let mut malformed_tail = jsonl([record("valid")]);
    malformed_tail.extend_from_slice(b"invalid\n");
    let mut foreign = record("foreign");
    foreign["tenantId"] = json!("foreign");
    for bytes in [
        Vec::new(),
        jsonl([record("a"), record("A")]),
        jsonl([record("same"), record("same")]),
        jsonl([record("valid"), foreign]),
        malformed_tail,
        vec![b' '; MAX_LINE_BYTES + 1],
    ] {
        let expected = load(&bytes).map(|index| index.len());
        assert_eq!(
            validate_scoped_count(Cursor::new(&bytes), "glorifier", "agent-1"),
            expected
        );
    }
}
