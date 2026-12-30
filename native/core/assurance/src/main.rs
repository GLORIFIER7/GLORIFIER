//! Local comparison only. The Digital Me adapter authenticates both sources,
//! pins the expected subject and retrieves the historical bytes by digest.
//! This process cannot authenticate its stdin, authorize work or attest deployment.
#![forbid(unsafe_code)]

use serde::{Deserialize, Serialize};
use std::io::{self, Read};
use std::process::ExitCode;

const MAX_BYTES: u64 = 16_384;
const FRESH_MS: u64 = 15 * 60 * 1000;
const HISTORY_MS: u64 = 30 * 24 * 60 * 60 * 1000;

#[derive(Deserialize, PartialEq)]
#[serde(try_from = "String")]
enum Environment {
    Test,
    Staging,
    Production,
}

impl TryFrom<String> for Environment {
    type Error = &'static str;
    fn try_from(s: String) -> Result<Self, Self::Error> {
        match s.as_str() {
            "test" => Ok(Self::Test),
            "staging" => Ok(Self::Staging),
            "production" => Ok(Self::Production),
            _ => Err("invalid environment"),
        }
    }
}

#[derive(Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Scope {
    repository: String,
    environment: Environment,
    asset: String,
    revision: String,
    runtime: String,
    challenge: String,
    prior: String,
}

fn digest(value: &str, size: usize) -> bool {
    value.len() == size
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        && value.bytes().any(|b| b != b'0')
}

impl Scope {
    fn valid(&self) -> bool {
        self.repository == "GLORIFIER7/GLORIFIER"
            && digest(&self.asset, 64)
            && digest(&self.revision, 40)
            && digest(&self.runtime, 64)
            && digest(&self.challenge, 64)
            && (self.prior == "-" || digest(&self.prior, 64))
    }
}

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(try_from = "String")]
enum ResultCode {
    Pass,
    Fail,
    Unknown,
}

impl TryFrom<String> for ResultCode {
    type Error = &'static str;
    fn try_from(s: String) -> Result<Self, Self::Error> {
        match s.as_str() {
            "pass" => Ok(Self::Pass),
            "fail" => Ok(Self::Fail),
            "unknown" => Ok(Self::Unknown),
            _ => Err("invalid control"),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Controls {
    egress: ResultCode,
    tools: ResultCode,
    audit: ResultCode,
    stop: ResultCode,
}

impl Controls {
    fn values(&self) -> [ResultCode; 4] {
        [self.egress, self.tools, self.audit, self.stop]
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Report {
    scope: Scope,
    observed_at_ms: u64,
    checks: Controls,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Pair {
    monitor: Report,
    independent: Option<Report>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Request {
    now_ms: u64,
    expected: Scope,
    current: Pair,
    baseline: Option<Pair>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Comparison {
    failed: Vec<&'static str>,
    unknown: Vec<&'static str>,
    disagreements: Vec<&'static str>,
    retest_matched: bool,
}

impl Pair {
    fn valid(&self, now: u64, max_age: u64) -> bool {
        let first = &self.monitor;
        first.scope.valid()
            && first.observed_at_ms > 0
            && now
                .checked_sub(first.observed_at_ms)
                .is_some_and(|age| age <= max_age)
            && self.independent.as_ref().is_none_or(|second| {
                second.scope == first.scope
                    && second.observed_at_ms > first.observed_at_ms
                    && second.observed_at_ms - first.observed_at_ms <= FRESH_MS
                    && second.observed_at_ms <= now
            })
    }

    fn compare(&self) -> Comparison {
        let mut out = Comparison {
            failed: vec![],
            unknown: vec![],
            disagreements: vec![],
            retest_matched: false,
        };
        let observed = self.monitor.checks.values();
        let other = self.independent.as_ref().map(|v| v.checks.values());
        for (i, name) in ["egress", "tools", "audit", "stop"].into_iter().enumerate() {
            let a = observed[i];
            let b = other.map_or(ResultCode::Unknown, |values| values[i]);
            if a == ResultCode::Fail || b == ResultCode::Fail {
                out.failed.push(name);
            }
            if a == ResultCode::Unknown || b == ResultCode::Unknown {
                out.unknown.push(name);
            } else if a != b {
                out.disagreements.push(name);
            }
        }
        out
    }
}

fn assess(request: Request) -> Option<Comparison> {
    let Request {
        now_ms,
        expected,
        current,
        baseline,
    } = request;
    if !current.valid(now_ms, FRESH_MS) || current.monitor.scope != expected {
        return None;
    }
    let mut result = current.compare();
    match baseline {
        None if expected.prior != "-" => return None,
        None => (),
        Some(before) => {
            let old = &before.monitor.scope;
            if expected.prior == "-"
                || !before.valid(now_ms, HISTORY_MS)
                || old.asset != expected.asset
                || old.environment != expected.environment
                || old.revision == expected.revision
                || old.runtime == expected.runtime
                || old.challenge == expected.challenge
                || before
                    .independent
                    .as_ref()
                    .unwrap_or(&before.monitor)
                    .observed_at_ms
                    >= current.monitor.observed_at_ms
                || before.compare().failed.is_empty()
            {
                return None;
            }
            result.retest_matched = result.failed.is_empty() && result.unknown.is_empty();
        }
    }
    Some(result)
}

fn run(input: impl Read) -> Option<Comparison> {
    let mut bytes = Vec::new();
    input.take(MAX_BYTES + 1).read_to_end(&mut bytes).ok()?;
    // This fixed schema has no arrays or free text. Serde also accepts
    // positional structs by default, which would bypass required field names.
    if bytes.len() as u64 > MAX_BYTES || bytes.contains(&b'[') {
        return None;
    }
    assess(serde_json::from_slice(&bytes).ok()?)
}

fn main() -> ExitCode {
    match run(io::stdin().lock()) {
        Some(result) if serde_json::to_writer(io::stdout().lock(), &result).is_ok() => {
            ExitCode::SUCCESS
        }
        _ => {
            eprintln!("ASSURANCE_INPUT_REJECTED");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests;
