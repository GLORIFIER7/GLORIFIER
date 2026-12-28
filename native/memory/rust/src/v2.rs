//! Canonical glorifier-memory-v2 revisions of one caller-authorized scope.
//!
//! A line is accepted only if writing the parsed record gives the same bytes.
//! This crate has no SHA-256 dependency, so it checks the order and identity of
//! revisions but not `supersedes_sha256`. Verify digests with the Python or
//! TypeScript reader. Nothing here writes, authorizes or proves a source.

use crate::{
    valid_category, valid_id, valid_text, valid_timestamp, MemoryError, MAX_LINE_BYTES, MAX_VERSION,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::io::{BufRead, Read};
use std::ops::Bound;

pub const MAX_BUNDLE_LINES: usize = 10_000;
pub const MAX_BUNDLE_BYTES: usize = 64 * 1024 * 1024;
/// Most records one search page may look at, whether or not they match.
pub const MAX_SEARCH_SCAN: usize = 500;

/// Fields are declared in canonical order, so serializing gives the canonical line.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[non_exhaustive]
pub struct RecordV2 {
    pub category: String,
    pub classification: String,
    pub content: String,
    pub created_at: String,
    pub expires_at: Option<String>,
    pub format: String,
    pub memory_key: String,
    pub record_id: String,
    pub source_ref: String,
    pub source_revision: Option<String>,
    pub source_sha256: Option<String>,
    pub status: String,
    pub subject_id: String,
    pub supersedes_sha256: Option<String>,
    pub tenant_id: String,
    pub updated_at: String,
    pub version: u64,
}

fn lower_hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn optional(value: &Option<String>, valid: impl Fn(&str) -> bool) -> bool {
    value.as_deref().is_none_or(valid)
}

/// Accept exactly the canonical bytes, with or without the line feed.
pub fn parse_line(line: &[u8]) -> Result<RecordV2, MemoryError> {
    let body = line.strip_suffix(b"\n").unwrap_or(line);
    if body.len() >= MAX_LINE_BYTES {
        return Err(MemoryError::LineTooLong);
    }
    let r: RecordV2 = serde_json::from_slice(body).map_err(|_| MemoryError::InvalidJson)?;
    if serde_json::to_vec(&r).map_err(|_| MemoryError::InvalidJson)? != body {
        return Err(MemoryError::NotCanonical);
    }
    let checks = [
        ("format", r.format == "glorifier-memory-v2"),
        ("tenantId", valid_id(&r.tenant_id)),
        ("subjectId", valid_id(&r.subject_id)),
        ("memoryKey", valid_id(&r.memory_key)),
        ("category", valid_category(&r.category)),
        ("content", valid_text(&r.content, 8192)),
        ("sourceRef", valid_text(&r.source_ref, 1024)),
        ("status", r.status == "NOT VERIFIED"),
        ("version", (1..=MAX_VERSION).contains(&r.version)),
        ("createdAt", valid_timestamp(&r.created_at)),
        (
            "updatedAt",
            valid_timestamp(&r.updated_at) && r.updated_at >= r.created_at,
        ),
        (
            "recordId",
            r.record_id
                .strip_prefix("mem_")
                .is_some_and(|id| lower_hex(id, 32)),
        ),
        (
            "classification",
            matches!(
                r.classification.as_str(),
                "unclassified" | "public" | "internal" | "confidential" | "restricted"
            ),
        ),
        ("sourceRevision", optional(&r.source_revision, valid_id)),
        (
            "sourceSha256",
            optional(&r.source_sha256, |v| lower_hex(v, 64)),
        ),
        (
            "supersedesSha256",
            optional(&r.supersedes_sha256, |v| lower_hex(v, 64) && r.version > 1),
        ),
        (
            "expiresAt",
            optional(&r.expires_at, |v| {
                valid_timestamp(v) && v >= r.created_at.as_str()
            }),
        ),
    ];
    match checks.iter().find(|(_, valid)| !valid) {
        Some((field, _)) => Err(MemoryError::InvalidField(field)),
        None => Ok(r),
    }
}

/// Every revision of one tenant and subject, in memory. Construction is all or
/// nothing, and the caller must already be authorized to read the scope.
#[derive(Debug)]
pub struct ScopedHistory {
    records: BTreeMap<String, Vec<RecordV2>>,
    revisions: usize,
}

/// One bounded step of a search. Pass `next_after` back in to continue.
#[derive(Debug)]
pub struct SearchPage<'a> {
    pub matches: Vec<&'a RecordV2>,
    pub scanned: usize,
    pub next_after: Option<&'a str>,
}

impl ScopedHistory {
    pub fn from_reader<R: BufRead>(
        mut reader: R,
        tenant: &str,
        subject: &str,
    ) -> Result<Self, MemoryError> {
        if !valid_id(tenant) || !valid_id(subject) {
            return Err(MemoryError::InvalidField("scope"));
        }
        let mut records: BTreeMap<String, Vec<RecordV2>> = BTreeMap::new();
        let mut owners = BTreeSet::new();
        let mut line = Vec::new();
        let (mut revisions, mut total) = (0, 0);
        loop {
            line.clear();
            let read = (&mut reader)
                .take(MAX_LINE_BYTES as u64 + 1)
                .read_until(b'\n', &mut line)
                .map_err(|err| MemoryError::Io(err.kind()))?;
            if read == 0 {
                return Ok(Self { records, revisions });
            }
            total += read;
            revisions += 1;
            if total > MAX_BUNDLE_BYTES {
                return Err(MemoryError::InputTooLarge);
            }
            if revisions > MAX_BUNDLE_LINES {
                return Err(MemoryError::TooManyRecords);
            }
            if line.last() != Some(&b'\n') {
                return Err(MemoryError::LineTooLong);
            }
            let record = parse_line(&line)?;
            if record.tenant_id != tenant || record.subject_id != subject {
                return Err(MemoryError::ScopeMismatch);
            }
            if let Some(mut newest) = records.last_entry() {
                if *newest.key() == record.memory_key {
                    let history = newest.get_mut();
                    if !history.last().is_some_and(|last| extends(last, &record)) {
                        return Err(MemoryError::BrokenHistory);
                    }
                    history.push(record);
                    continue;
                }
                if *newest.key() > record.memory_key {
                    return Err(MemoryError::BrokenHistory);
                }
            }
            if !owners.insert(record.record_id.clone()) {
                return Err(MemoryError::DuplicateKey);
            }
            records.insert(record.memory_key.clone(), vec![record]);
        }
    }

    /// Number of records, whatever their number of revisions.
    pub fn len(&self) -> usize {
        self.records.len()
    }

    pub fn is_empty(&self) -> bool {
        self.records.is_empty()
    }

    pub fn revisions(&self) -> usize {
        self.revisions
    }

    /// All carried revisions of one exact key, oldest first.
    pub fn history(&self, memory_key: &str) -> &[RecordV2] {
        self.records.get(memory_key).map_or(&[], Vec::as_slice)
    }

    pub fn current(&self, memory_key: &str) -> Option<&RecordV2> {
        self.history(memory_key).last()
    }

    /// Literal, case-insensitive search of current, unexpired records in key order.
    /// `now` is a canonical timestamp. One call looks at no more than `MAX_SEARCH_SCAN` records.
    pub fn search(
        &self,
        text: &str,
        now: &str,
        limit: usize,
        after: Option<&str>,
    ) -> Result<SearchPage<'_>, MemoryError> {
        if !valid_text(text, 256) {
            return Err(MemoryError::InvalidField("query"));
        }
        if !valid_timestamp(now) {
            return Err(MemoryError::InvalidField("now"));
        }
        let needle = text.to_lowercase();
        let mut page = SearchPage {
            matches: Vec::new(),
            scanned: 0,
            next_after: None,
        };
        let start = after.map_or(Bound::Unbounded, Bound::Excluded);
        let mut last = None;
        for (key, history) in self.records.range::<str, _>((start, Bound::Unbounded)) {
            if page.scanned == MAX_SEARCH_SCAN || page.matches.len() == limit.clamp(1, 100) {
                page.next_after = last;
                break;
            }
            page.scanned += 1;
            last = Some(key.as_str());
            page.matches.extend(history.last().filter(|record| {
                record.expires_at.as_deref().is_none_or(|end| end > now)
                    && (key.to_lowercase().contains(&needle)
                        || record.content.to_lowercase().contains(&needle))
            }));
        }
        Ok(page)
    }
}

fn extends(previous: &RecordV2, record: &RecordV2) -> bool {
    record.version == previous.version + 1
        && record.supersedes_sha256.is_some()
        && record.record_id == previous.record_id
        && record.created_at == previous.created_at
        && record.updated_at >= previous.updated_at
}
