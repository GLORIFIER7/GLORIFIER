//! Model-free microbenchmark. It measures only local shared-budget accounting,
//! not provider inference, database work, OS containment or production performance.
use glorifier_core::ExecutionBudget;
use std::hint::black_box;
use std::time::{Duration, Instant};

fn main() {
    const SAMPLES: usize = 50;
    const OPERATIONS: u32 = 10_000;
    let mut elapsed = Vec::with_capacity(SAMPLES);
    for _ in 0..SAMPLES {
        let budget =
            ExecutionBudget::new(Duration::from_secs(10), OPERATIONS, u64::from(OPERATIONS))
                .unwrap();
        let start = Instant::now();
        for _ in 0..OPERATIONS {
            black_box(budget.begin_attempt()).unwrap();
            black_box(budget.reserve_output(1)).unwrap();
        }
        elapsed.push(start.elapsed().as_nanos());
    }
    elapsed.sort_unstable();
    let percentile = |percentage: usize| elapsed[(SAMPLES * percentage).div_ceil(100) - 1];
    let total: u128 = elapsed.iter().sum();
    println!("samples={SAMPLES} pairs_per_sample={OPERATIONS} p50_batch_ns={} p95_batch_ns={} p99_batch_ns={} total_batch_ns={total}", percentile(50), percentile(95), percentile(99));
}
