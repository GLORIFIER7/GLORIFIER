//! Local read-only model-trust preflight for native workers.
//!
//! The authoritative registry remains the existing TypeScript/PostgreSQL
//! control plane. This module cannot establish the provenance, freshness or
//! authority of a snapshot, update trust, verify served model identity, or
//! authorize a capability. The caller must obtain a fresh trusted registry
//! observation for every dispatch and revalidate after inference; it must
//! separately enforce GEAS, connection scope and budget/cost authorization.
//! A successful preflight is not an execution grant.

use crate::{BudgetError, ExecutionBudget};

/// Exact registry fields, projected by a trusted host adapter. Not a wire
/// format or authorization token; do not populate from a model or tool response.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelTrustSnapshot {
    pub provider: String,
    pub model: String,
    pub status: String,
    pub risk_score: i64,
    pub violation_count: i64,
}

/// The registry read either supplies an observation, establishes its absence,
/// or cannot establish either. Unavailable and absent are both denied.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ModelTrustObservation {
    Unavailable,
    Absent,
    Observed(ModelTrustSnapshot),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelTrustRefusal {
    InvalidIdentity,
    RegistryUnavailable,
    MissingObservation,
    IdentityMismatch,
    StateDenied,
}

/// Failure at either the trust preflight or the existing resource budget.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelAttemptRefusal {
    Trust(ModelTrustRefusal),
    Budget(BudgetError),
}

/// Scoped state predicate matching the integer projection of
/// `src/lib/ai/model-trust.ts:modelCanRun`. Unknown or missing states, negative
/// values, and values outside the admitted range are denied. Rust's signed
/// integer representation cannot encode NaN or a fractional counter.
pub fn model_trust_state_allows(snapshot: Option<&ModelTrustSnapshot>) -> bool {
    snapshot.is_some_and(|state| {
        matches!(state.status.as_str(), "probation" | "trusted")
            && (0..50).contains(&state.risk_score)
            && (0..3).contains(&state.violation_count)
    })
}

// Native admission uses exact, bounded registry identities, with no aliasing
// or normalization. Reject extra Unicode whitespace conservatively.
fn valid_identity(provider: &str, model: &str) -> bool {
    let mut bytes = provider.bytes();
    provider.len() <= 32
        && bytes.next().is_some_and(|b| b.is_ascii_lowercase())
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !model.is_empty()
        && model.encode_utf16().take(257).count() <= 256
        && !model.eq_ignore_ascii_case("auto")
        && !model
            .chars()
            .any(|c| c.is_whitespace() || c == '\u{feff}' || c <= '\u{1f}' || c == '\u{7f}')
}

/// Validate the observation against the exact requested registry identity.
/// This is a precondition only, suitable for repeat checks (including output
/// admission) by a trusted host. It does not validate external provenance.
pub fn check_model_trust(
    provider: &str,
    model: &str,
    observation: &ModelTrustObservation,
) -> Result<(), ModelTrustRefusal> {
    if !valid_identity(provider, model) {
        return Err(ModelTrustRefusal::InvalidIdentity);
    }
    let snapshot = match observation {
        ModelTrustObservation::Unavailable => return Err(ModelTrustRefusal::RegistryUnavailable),
        ModelTrustObservation::Absent => return Err(ModelTrustRefusal::MissingObservation),
        ModelTrustObservation::Observed(snapshot) => snapshot,
    };
    if snapshot.provider != provider || snapshot.model != model {
        return Err(ModelTrustRefusal::IdentityMismatch);
    }
    if !model_trust_state_allows(Some(snapshot)) {
        return Err(ModelTrustRefusal::StateDenied);
    }
    Ok(())
}

impl ExecutionBudget {
    /// Run the model-trust preflight for this attempt, then atomically consume
    /// an attempt from the existing shared budget. No successful observation
    /// is cached or reused by this module. The supplied reader must perform a
    /// fresh trusted registry read; it is never invoked under the budget mutex.
    /// Trust refusal consumes no attempt, and cancellation/deadline is checked
    /// again after the reader returns. The observation and budget are not a
    /// distributed transaction; revocation after the observation is possible.
    /// All model dispatch paths must use their own governed authorization and
    /// revalidation. The generic budget API remains for non-model work.
    pub fn begin_model_attempt(
        &self,
        provider: &str,
        model: &str,
        read_observation: impl FnOnce() -> ModelTrustObservation,
    ) -> Result<(), ModelAttemptRefusal> {
        self.check().map_err(ModelAttemptRefusal::Budget)?;
        if !valid_identity(provider, model) {
            return Err(ModelAttemptRefusal::Trust(
                ModelTrustRefusal::InvalidIdentity,
            ));
        }
        let observation = read_observation();
        check_model_trust(provider, model, &observation).map_err(ModelAttemptRefusal::Trust)?;
        self.begin_attempt().map_err(ModelAttemptRefusal::Budget)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::time::Duration;

    fn snapshot(status: &str, risk: i64, violations: i64) -> ModelTrustSnapshot {
        ModelTrustSnapshot {
            provider: "fixture".to_string(),
            model: "fixture-v1".to_string(),
            status: status.to_string(),
            risk_score: risk,
            violation_count: violations,
        }
    }

    fn observed(status: &str, risk: i64, violations: i64) -> ModelTrustObservation {
        ModelTrustObservation::Observed(snapshot(status, risk, violations))
    }

    #[test]
    fn shared_type_script_registry_state_fixtures() {
        let mut lines = include_str!("../fixtures/model-trust-state-v1.tsv").lines();
        assert_eq!(
            lines.next(),
            Some("case\tstatus\trisk_score\tviolation_count\tallowed")
        );
        let mut count = 0;
        for line in lines {
            let fields: Vec<_> = line.split('\t').collect();
            assert_eq!(fields.len(), 5, "fixture {line}");
            let state = (fields[1] != "-").then(|| {
                snapshot(
                    fields[1],
                    fields[2].parse().unwrap(),
                    fields[3].parse().unwrap(),
                )
            });
            let allowed = fields[4].parse::<bool>().unwrap();
            assert_eq!(
                model_trust_state_allows(state.as_ref()),
                allowed,
                "{}",
                fields[0]
            );
            count += 1;
        }
        assert_eq!(count, 22);
    }

    #[test]
    fn observation_is_bound_to_the_exact_identity_and_fails_closed() {
        let good = observed("trusted", 49, 2);
        assert_eq!(check_model_trust("fixture", "fixture-v1", &good), Ok(()));
        for (provider, model) in [
            ("other", "fixture-v1"),
            ("fixture", "different-model"),
            ("fixture", "Fixture-v1"),
        ] {
            assert_eq!(
                check_model_trust(provider, model, &good),
                Err(ModelTrustRefusal::IdentityMismatch)
            );
        }
        for (provider, model) in [
            ("", "fixture-v1"),
            ("Fixture", "fixture-v1"),
            ("fixture!", "fixture-v1"),
            ("fixture", ""),
            ("fixture", "auto"),
            ("fixture", "AuTo"),
            ("fixture", "fixture v1"),
            ("fixture", "fixture\u{feff}v1"),
            ("fixture", "fixture\u{7f}v1"),
        ] {
            assert_eq!(
                check_model_trust(provider, model, &good),
                Err(ModelTrustRefusal::InvalidIdentity)
            );
        }
        assert_eq!(
            check_model_trust("fixture", &"🦀".repeat(129), &good),
            Err(ModelTrustRefusal::InvalidIdentity)
        );
        assert_eq!(
            check_model_trust("fixture", "fixture-v1", &ModelTrustObservation::Unavailable),
            Err(ModelTrustRefusal::RegistryUnavailable)
        );
        assert_eq!(
            check_model_trust("fixture", "fixture-v1", &ModelTrustObservation::Absent),
            Err(ModelTrustRefusal::MissingObservation)
        );
        for state in ["unknown", "degraded", "quarantined", "human-reviewed"] {
            assert_eq!(
                check_model_trust("fixture", "fixture-v1", &observed(state, 0, 0)),
                Err(ModelTrustRefusal::StateDenied)
            );
        }
    }

    #[test]
    fn every_model_attempt_reads_trust_and_denials_do_not_consume_budget() {
        let budget = ExecutionBudget::new(Duration::from_secs(10), 2, 8).unwrap();
        let reads = Cell::new(0);
        let attempt = |observation| {
            budget.begin_model_attempt("fixture", "fixture-v1", || {
                reads.set(reads.get() + 1);
                observation
            })
        };
        attempt(observed("probation", 0, 0)).unwrap();
        assert_eq!(
            attempt(observed("quarantined", 100, 3)),
            Err(ModelAttemptRefusal::Trust(ModelTrustRefusal::StateDenied))
        );
        assert_eq!(
            attempt(ModelTrustObservation::Unavailable),
            Err(ModelAttemptRefusal::Trust(
                ModelTrustRefusal::RegistryUnavailable
            ))
        );
        assert_eq!(
            attempt(ModelTrustObservation::Absent),
            Err(ModelAttemptRefusal::Trust(
                ModelTrustRefusal::MissingObservation
            ))
        );
        // Simulate a trusted read for a different model; never spend an attempt
        // or treat matching state labels as matching identity.
        let mut other = snapshot("trusted", 0, 0);
        other.model = "other-model".into();
        assert_eq!(
            attempt(ModelTrustObservation::Observed(other)),
            Err(ModelAttemptRefusal::Trust(
                ModelTrustRefusal::IdentityMismatch
            ))
        );
        // Only a fresh observation from the authoritative registry can supply
        // an admitted state. This fixture does not exercise reinstatement.
        attempt(observed("trusted", 0, 0)).unwrap();
        assert_eq!(
            attempt(observed("trusted", 0, 0)),
            Err(ModelAttemptRefusal::Budget(BudgetError::AttemptsExhausted))
        );
        assert_eq!(reads.get(), 7);
    }

    #[test]
    fn cancellation_during_the_registry_read_prevents_budget_admission() {
        let budget = ExecutionBudget::new(Duration::from_secs(10), 1, 8).unwrap();
        assert_eq!(
            budget.begin_model_attempt("fixture", "fixture-v1", || {
                budget.cancel().unwrap();
                observed("trusted", 0, 0)
            }),
            Err(ModelAttemptRefusal::Budget(BudgetError::Cancelled))
        );
        assert_eq!(
            budget.begin_model_attempt("fixture", "fixture-v1", || {
                panic!("a cancelled attempt must not read the registry")
            }),
            Err(ModelAttemptRefusal::Budget(BudgetError::Cancelled))
        );
    }
}
