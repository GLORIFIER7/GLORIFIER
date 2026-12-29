//! Read-only, bounded access to portable GLORIFIER memory v1 JSONL.
//! This is a local data boundary, not a permission check or evidence verifier.
#![forbid(unsafe_code)]

pub mod v2;

use serde::{Deserialize, Serialize};
use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::io::{self, BufRead, Read};

pub const MAX_LINE_BYTES: usize = 16_384;
pub const MAX_INPUT_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_RECORDS: usize = 1_000;
pub(crate) const MAX_VERSION: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MemoryError {
    InvalidJson,
    InvalidField(&'static str),
    LineTooLong,
    InputTooLarge,
    TooManyRecords,
    ScopeMismatch,
    DuplicateKey,
    NotCanonical,
    BrokenHistory,
    Io(io::ErrorKind),
}

impl fmt::Display for MemoryError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidJson => write!(f, "invalid memory record JSON"),
            Self::InvalidField(field) => write!(f, "invalid memory field: {field}"),
            Self::LineTooLong => write!(f, "memory record line exceeds 16 KiB"),
            Self::InputTooLarge => write!(f, "memory export exceeds its byte limit"),
            Self::TooManyRecords => write!(f, "memory export exceeds its record limit"),
            Self::ScopeMismatch => write!(f, "memory record outside the expected scope"),
            Self::DuplicateKey => write!(f, "duplicate memory key"),
            Self::NotCanonical => write!(f, "memory v2 line is not canonical"),
            Self::BrokenHistory => {
                write!(f, "memory v2 bundle is out of order or skips a revision")
            }
            Self::Io(kind) => write!(f, "memory read failed ({kind:?})"),
        }
    }
}

impl std::error::Error for MemoryError {}

// Deserialize the struct directly (not via a JSON Value/map). Serde rejects
// unknown, missing and duplicate fields, including escaped duplicate keys.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawRecord {
    tenant_id: String,
    subject_id: String,
    memory_key: String,
    category: String,
    content: String,
    source_ref: String,
    status: String,
    version: serde_json::Number,
    created_at: String,
    updated_at: String,
}

/// A validated, immutable portable record. Its source reference is an
/// unverified claim, never authorization or an instruction.
#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryRecord {
    tenant_id: String,
    subject_id: String,
    memory_key: String,
    category: String,
    content: String,
    source_ref: String,
    status: String,
    version: u64,
    created_at: String,
    updated_at: String,
}

impl MemoryRecord {
    pub fn tenant_id(&self) -> &str {
        &self.tenant_id
    }
    pub fn subject_id(&self) -> &str {
        &self.subject_id
    }
    pub fn memory_key(&self) -> &str {
        &self.memory_key
    }
    pub fn category(&self) -> &str {
        &self.category
    }
    pub fn content(&self) -> &str {
        &self.content
    }
    pub fn source_ref(&self) -> &str {
        &self.source_ref
    }
    pub fn status(&self) -> &str {
        &self.status
    }
    pub fn version(&self) -> u64 {
        self.version
    }
    pub fn created_at(&self) -> &str {
        &self.created_at
    }
    pub fn updated_at(&self) -> &str {
        &self.updated_at
    }
}

pub(crate) fn valid_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 128
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(b))
}

pub(crate) fn valid_category(value: &str) -> bool {
    matches!(value, "identity" | "fact" | "decision" | "episode")
}

// Require a non-blank string under both existing text conventions. Rust's
// Unicode whitespace includes U+0085; Python additionally strips U+001C-001F,
// and JavaScript trims U+FEFF. Do not normalize or modify the stored text.
pub(crate) fn valid_text(value: &str, max_bytes: usize) -> bool {
    value.len() <= max_bytes
        && !value.contains('\0')
        && value
            .chars()
            .any(|ch| !ch.is_whitespace() && !matches!(ch, '\u{001c}'..='\u{001f}'))
        && value
            .chars()
            .any(|ch| (ch == '\u{0085}' || !ch.is_whitespace()) && ch != '\u{feff}')
}

fn decimal(bytes: &[u8]) -> u32 {
    bytes.iter().fold(0, |n, b| n * 10 + u32::from(*b - b'0'))
}

pub(crate) fn valid_timestamp(value: &str) -> bool {
    let b = value.as_bytes();
    if b.len() != 24 {
        return false;
    }
    for (i, &byte) in b.iter().enumerate() {
        let valid = match i {
            4 | 7 => byte == b'-',
            10 => byte == b'T',
            13 | 16 => byte == b':',
            19 => byte == b'.',
            23 => byte == b'Z',
            _ => byte.is_ascii_digit(),
        };
        if !valid {
            return false;
        }
    }
    let year = decimal(&b[0..4]);
    let month = decimal(&b[5..7]);
    let day = decimal(&b[8..10]);
    let hour = decimal(&b[11..13]);
    let minute = decimal(&b[14..16]);
    let second = decimal(&b[17..19]);
    if year == 0 || hour >= 24 || minute >= 60 || second >= 60 {
        return false;
    }
    let leap = year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    (1..=days).contains(&day)
}

fn valid_version(n: &serde_json::Number) -> Option<u64> {
    if let Some(v) = n.as_u64() {
        return (1..=MAX_VERSION).contains(&v).then_some(v);
    }
    let v = n.as_f64()?;
    if v.is_finite() && v.fract() == 0.0 && v >= 1.0 && v <= MAX_VERSION as f64 {
        Some(v as u64)
    } else {
        None
    }
}

/// Validate one complete UTF-8 JSON record. Errors omit private record values.
pub fn parse_record(bytes: &[u8]) -> Result<MemoryRecord, MemoryError> {
    if bytes.len() > MAX_LINE_BYTES {
        return Err(MemoryError::LineTooLong);
    }
    let text = std::str::from_utf8(bytes).map_err(|_| MemoryError::InvalidJson)?;
    // Serde's struct visitor also supports sequence encodings; the v1 wire
    // contract permits only a JSON object.
    if !text
        .trim_start_matches([' ', '\t', '\r', '\n'])
        .starts_with('{')
    {
        return Err(MemoryError::InvalidJson);
    }
    let r: RawRecord = serde_json::from_str(text).map_err(|_| MemoryError::InvalidJson)?;
    for (field, value) in [
        ("tenantId", &r.tenant_id),
        ("subjectId", &r.subject_id),
        ("memoryKey", &r.memory_key),
    ] {
        if !valid_id(value) {
            return Err(MemoryError::InvalidField(field));
        }
    }
    if !valid_category(&r.category) {
        return Err(MemoryError::InvalidField("category"));
    }
    if !valid_text(&r.content, 8192) {
        return Err(MemoryError::InvalidField("content"));
    }
    if !valid_text(&r.source_ref, 1024) {
        return Err(MemoryError::InvalidField("sourceRef"));
    }
    if r.status != "NOT VERIFIED" {
        return Err(MemoryError::InvalidField("status"));
    }
    let version = valid_version(&r.version).ok_or(MemoryError::InvalidField("version"))?;
    for (field, value) in [("createdAt", &r.created_at), ("updatedAt", &r.updated_at)] {
        if !valid_timestamp(value) {
            return Err(MemoryError::InvalidField(field));
        }
    }
    Ok(MemoryRecord {
        tenant_id: r.tenant_id,
        subject_id: r.subject_id,
        memory_key: r.memory_key,
        category: r.category,
        content: r.content,
        source_ref: r.source_ref,
        status: r.status,
        version,
        created_at: r.created_at,
        updated_at: r.updated_at,
    })
}

/// Validates the complete scoped export and returns its record count without
/// retaining record content. The duplicate-key set is bounded by MAX_RECORDS.
/// Like the index, this does not establish authorization or authenticity.
pub fn validate_scoped_count<R: BufRead>(
    reader: R,
    expected_tenant: &str,
    expected_subject: &str,
) -> Result<usize, MemoryError> {
    let mut keys = BTreeSet::new();
    scan_scoped_records(reader, expected_tenant, expected_subject, |record| {
        if keys.insert(record.memory_key) {
            Ok(())
        } else {
            Err(MemoryError::DuplicateKey)
        }
    })
}

fn scan_scoped_records<R: BufRead>(
    mut reader: R,
    expected_tenant: &str,
    expected_subject: &str,
    mut accept: impl FnMut(MemoryRecord) -> Result<(), MemoryError>,
) -> Result<usize, MemoryError> {
    if !valid_id(expected_tenant) {
        return Err(MemoryError::InvalidField("tenantId"));
    }
    if !valid_id(expected_subject) {
        return Err(MemoryError::InvalidField("subjectId"));
    }
    let mut count = 0;
    let mut line = Vec::new();
    let mut total = 0usize;
    loop {
        line.clear();
        // Stop the reader before allocating an unbounded line. Also cap
        // total bytes, including blank lines, rather than trusting file size.
        let cap = (MAX_LINE_BYTES + 1).min(MAX_INPUT_BYTES - total + 1);
        let read = (&mut reader)
            .take(cap as u64)
            .read_until(b'\n', &mut line)
            .map_err(|err| MemoryError::Io(err.kind()))?;
        if read == 0 {
            break;
        }
        total += read;
        if total > MAX_INPUT_BYTES {
            return Err(MemoryError::InputTooLarge);
        }
        if read > MAX_LINE_BYTES {
            return Err(MemoryError::LineTooLong);
        }
        if line
            .iter()
            .all(|b| matches!(*b, b' ' | b'\t' | b'\r' | b'\n'))
        {
            continue;
        }
        if count == MAX_RECORDS {
            return Err(MemoryError::TooManyRecords);
        }
        let record = parse_record(&line)?;
        if record.tenant_id != expected_tenant || record.subject_id != expected_subject {
            return Err(MemoryError::ScopeMismatch);
        }
        accept(record)?;
        count += 1;
    }
    Ok(count)
}

/// An ephemeral index over one caller-authorized tenant/subject export.
/// Construction is all-or-nothing. This never writes or imports data, proves
/// snapshot authenticity, or establishes that the caller is authorized.
pub struct ScopedMemoryIndex {
    tenant_id: String,
    subject_id: String,
    records: BTreeMap<String, MemoryRecord>,
}

impl ScopedMemoryIndex {
    pub fn from_reader<R: BufRead>(
        reader: R,
        expected_tenant: &str,
        expected_subject: &str,
    ) -> Result<Self, MemoryError> {
        let mut records = BTreeMap::new();
        scan_scoped_records(
            reader,
            expected_tenant,
            expected_subject,
            |record| match records.entry(record.memory_key.clone()) {
                Entry::Vacant(entry) => {
                    entry.insert(record);
                    Ok(())
                }
                Entry::Occupied(_) => Err(MemoryError::DuplicateKey),
            },
        )?;
        Ok(Self {
            tenant_id: expected_tenant.to_owned(),
            subject_id: expected_subject.to_owned(),
            records,
        })
    }

    pub fn tenant_id(&self) -> &str {
        &self.tenant_id
    }

    pub fn subject_id(&self) -> &str {
        &self.subject_id
    }

    pub fn len(&self) -> usize {
        self.records.len()
    }

    pub fn is_empty(&self) -> bool {
        self.records.is_empty()
    }

    /// Exact, case-sensitive key lookup in the already scoped index.
    pub fn get(&self, memory_key: &str) -> Option<&MemoryRecord> {
        self.records.get(memory_key)
    }
}
