//! Local cooperative resource accounting. This crate does not grant authority,
//! start a process, implement a scheduler, or enforce OS-level containment.
#![forbid(unsafe_code)]

use std::fmt;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BudgetError {
    InvalidLimits,
    Cancelled,
    DeadlineExceeded,
    AttemptsExhausted,
    OutputLimitExceeded,
    StateUnavailable,
}

impl fmt::Display for BudgetError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidLimits => "invalid execution limits",
            Self::Cancelled => "execution cancelled",
            Self::DeadlineExceeded => "execution deadline exceeded",
            Self::AttemptsExhausted => "execution attempts exhausted",
            Self::OutputLimitExceeded => "execution output limit exceeded",
            Self::StateUnavailable => "execution budget state unavailable",
        })
    }
}

impl std::error::Error for BudgetError {}

#[derive(Debug)]
struct State {
    deadline: Instant,
    cancelled: bool,
    remaining_attempts: u32,
    remaining_output_bytes: u64,
}

/// One shared, non-resettable budget per local execution. Cloning never replenishes
/// attempts or output. Calling code must check authorization separately, bind
/// the budget to one mission/attempt lineage, and durably reconcile side effects.
/// A successful check is not an authorization or a promise about future time.
#[derive(Debug, Clone)]
pub struct ExecutionBudget(Arc<Mutex<State>>);

impl ExecutionBudget {
    pub fn new(
        timeout: Duration,
        max_attempts: u32,
        max_output_bytes: u64,
    ) -> Result<Self, BudgetError> {
        Self::new_at(Instant::now(), timeout, max_attempts, max_output_bytes)
    }

    fn new_at(
        now: Instant,
        timeout: Duration,
        max_attempts: u32,
        max_output_bytes: u64,
    ) -> Result<Self, BudgetError> {
        if timeout.is_zero() || max_attempts == 0 {
            return Err(BudgetError::InvalidLimits);
        }
        let deadline = now.checked_add(timeout).ok_or(BudgetError::InvalidLimits)?;
        Ok(Self(Arc::new(Mutex::new(State {
            deadline,
            cancelled: false,
            remaining_attempts: max_attempts,
            remaining_output_bytes: max_output_bytes,
        }))))
    }

    fn lock(&self) -> Result<MutexGuard<'_, State>, BudgetError> {
        self.0.lock().map_err(|_| BudgetError::StateUnavailable)
    }

    fn active(state: &State, now: Instant) -> Result<(), BudgetError> {
        if state.cancelled {
            return Err(BudgetError::Cancelled);
        }
        if now >= state.deadline {
            return Err(BudgetError::DeadlineExceeded);
        }
        Ok(())
    }

    /// Cooperatively check a running execution before another bounded unit of work.
    pub fn check(&self) -> Result<(), BudgetError> {
        let state = self.lock()?;
        Self::active(&state, Instant::now())
    }

    /// Atomically consume an attempt. Never refunds an ambiguous or failed dispatch.
    pub fn begin_attempt(&self) -> Result<(), BudgetError> {
        let mut state = self.lock()?;
        Self::active(&state, Instant::now())?;
        state.remaining_attempts = state
            .remaining_attempts
            .checked_sub(1)
            .ok_or(BudgetError::AttemptsExhausted)?;
        Ok(())
    }

    /// Reserve bytes before retaining or forwarding output. A rejected reservation
    /// does not consume bytes. An accepted reservation is never refunded.
    pub fn reserve_output(&self, bytes: u64) -> Result<(), BudgetError> {
        let mut state = self.lock()?;
        Self::active(&state, Instant::now())?;
        state.remaining_output_bytes = state
            .remaining_output_bytes
            .checked_sub(bytes)
            .ok_or(BudgetError::OutputLimitExceeded)?;
        Ok(())
    }

    /// Cancellation propagates to all clones. This cannot interrupt uncooperative
    /// work; process termination and external-action reconciliation belong to the caller.
    pub fn cancel(&self) -> Result<(), BudgetError> {
        self.lock()?.cancelled = true;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;

    #[test]
    fn invalid_limits_fail_closed() {
        assert_eq!(
            ExecutionBudget::new(Duration::ZERO, 1, 1).unwrap_err(),
            BudgetError::InvalidLimits
        );
        assert_eq!(
            ExecutionBudget::new(Duration::from_secs(1), 0, 1).unwrap_err(),
            BudgetError::InvalidLimits
        );
        assert_eq!(
            ExecutionBudget::new(Duration::MAX, 1, 1).unwrap_err(),
            BudgetError::InvalidLimits
        );
    }

    #[test]
    fn absolute_deadline_boundary_is_inclusive() {
        let now = Instant::now();
        let budget = ExecutionBudget::new_at(now, Duration::from_secs(1), 1, 1).unwrap();
        let state = budget.lock().unwrap();
        assert_eq!(ExecutionBudget::active(&state, now), Ok(()));
        assert_eq!(
            ExecutionBudget::active(&state, now + Duration::from_secs(1)),
            Err(BudgetError::DeadlineExceeded)
        );
    }

    #[test]
    fn expired_budget_refuses_public_methods() {
        let start = Instant::now().checked_sub(Duration::from_secs(1)).unwrap();
        let budget = ExecutionBudget::new_at(start, Duration::from_millis(1), 1, 1).unwrap();
        assert_eq!(budget.check(), Err(BudgetError::DeadlineExceeded));
        assert_eq!(budget.begin_attempt(), Err(BudgetError::DeadlineExceeded));
        assert_eq!(budget.reserve_output(1), Err(BudgetError::DeadlineExceeded));
    }

    #[test]
    fn output_limits_are_cumulative_and_rejection_is_non_consuming() {
        let budget = ExecutionBudget::new(Duration::from_secs(10), 1, 5).unwrap();
        assert_eq!(
            budget.reserve_output(u64::MAX),
            Err(BudgetError::OutputLimitExceeded)
        );
        budget.reserve_output(2).unwrap();
        budget.clone().reserve_output(3).unwrap();
        assert_eq!(
            budget.reserve_output(1),
            Err(BudgetError::OutputLimitExceeded)
        );
        assert_eq!(budget.reserve_output(0), Ok(()));
    }

    #[test]
    fn cloned_budget_cannot_replenish_attempts() {
        let budget = ExecutionBudget::new(Duration::from_secs(10), 2, 0).unwrap();
        budget.begin_attempt().unwrap();
        budget.clone().begin_attempt().unwrap();
        assert_eq!(budget.begin_attempt(), Err(BudgetError::AttemptsExhausted));
        assert_eq!(budget.check(), Ok(())); // an admitted attempt can finish
        assert_eq!(
            budget.reserve_output(1),
            Err(BudgetError::OutputLimitExceeded)
        );
    }

    #[test]
    fn cancellation_propagates_and_is_idempotent() {
        let budget = ExecutionBudget::new(Duration::from_secs(10), 2, 10).unwrap();
        let handle = budget.clone();
        thread::spawn(move || handle.cancel().unwrap())
            .join()
            .unwrap();
        assert_eq!(budget.cancel(), Ok(()));
        assert_eq!(budget.check(), Err(BudgetError::Cancelled));
        assert_eq!(budget.begin_attempt(), Err(BudgetError::Cancelled));
        assert_eq!(budget.reserve_output(0), Err(BudgetError::Cancelled));
    }

    #[test]
    fn concurrent_admission_and_output_never_exceed_the_shared_caps() {
        let budget = ExecutionBudget::new(Duration::from_secs(10), 37, 103).unwrap();
        let workers: Vec<_> = (0..8)
            .map(|_| {
                let budget = budget.clone();
                thread::spawn(move || {
                    let mut attempts = 0;
                    let mut bytes = 0;
                    for _ in 0..100 {
                        match budget.begin_attempt() {
                            Ok(()) => attempts += 1,
                            Err(BudgetError::AttemptsExhausted) => (),
                            Err(error) => panic!("unexpected: {error}"),
                        }
                        match budget.reserve_output(1) {
                            Ok(()) => bytes += 1,
                            Err(BudgetError::OutputLimitExceeded) => (),
                            Err(error) => panic!("unexpected: {error}"),
                        }
                    }
                    (attempts, bytes)
                })
            })
            .collect();
        let (attempts, bytes) = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .fold((0, 0), |acc, x| (acc.0 + x.0, acc.1 + x.1));
        assert_eq!((attempts, bytes), (37, 103));
    }

    #[test]
    fn poison_is_not_silently_recovered() {
        let budget = ExecutionBudget::new(Duration::from_secs(10), 1, 1).unwrap();
        let clone = budget.clone();
        assert!(thread::spawn(move || {
            let _state = clone.0.lock().unwrap();
            panic!("fixture");
        })
        .join()
        .is_err());
        assert_eq!(budget.check(), Err(BudgetError::StateUnavailable));
        assert_eq!(budget.begin_attempt(), Err(BudgetError::StateUnavailable));
        assert_eq!(budget.reserve_output(0), Err(BudgetError::StateUnavailable));
        assert_eq!(budget.cancel(), Err(BudgetError::StateUnavailable));
    }
}
