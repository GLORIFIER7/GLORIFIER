/** Pure GEAS sustainability advisory. Not an authority, lease, billing or evidence verifier.
 * Only a trusted caller may supply the prevalidated facts and eligible model list.
 * The existing executor must still enforce all governance and safety controls.
 */
const bools = ['authorized', 'leaseAcquired', 'requiredSafetyCheck', 'currentEvidenceReusable',
  'activeDuplicate', 'deterministicCapable', 'retryable'];
const count = value => Number.isSafeInteger(value) && value >= 0;
const nonblank = value => typeof value === 'string' && value.trim().length > 0;
const defer = reason => ({ action: 'defer', reason });

export function assessExecution(input) {
  if (!input || !bools.every(key => typeof input[key] === 'boolean') ||
      !['idle', 'work'].includes(input.trigger) || !count(input.attempts) ||
      !count(input.maxAttempts) || input.maxAttempts === 0 || !Array.isArray(input.eligibleModels)) {
    return defer('invalid-or-missing-policy-input');
  }
  if (!input.authorized) return defer('authority-required');
  if (!input.requiredSafetyCheck && input.trigger === 'idle') return { action: 'skip', reason: 'no-work' };
  if (input.activeDuplicate) return defer('existing-execution-owner');
  if (!input.requiredSafetyCheck && input.currentEvidenceReusable) return { action: 'reuse', reason: 'validated-current-evidence' };
  if (!input.leaseAcquired) return defer('lease-required');
  if (input.attempts >= input.maxAttempts) return defer('attempt-budget-exhausted');
  if (input.attempts > 0 && !input.retryable) return defer('failure-not-retryable');
  if (input.deterministicCapable) return { action: 'deterministic', reason: 'deterministic-capability' };
  // Rank is supplied by existing capability-aware routing, never inferred from token prices.
  const eligible = input.eligibleModels.filter(model => model && nonblank(model.id) &&
    count(model.rank) && model.freeConfirmed === true);
  eligible.sort((a, b) => a.rank - b.rank || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (!eligible.length) return defer('no-eligible-confirmed-free-model');
  return { action: 'model', modelId: eligible[0].id, reason: 'smallest-eligible-free-model' };
}

/** One trusted terminal aggregate per task in the same observation window and scope.
 * Include failed and successful attempts; null means unknown, not zero.
 * Results are descriptive arithmetic, not environmental or financial certification.
 */
export function summarizeEfficiency(tasks) {
  if (!Array.isArray(tasks)) throw new TypeError('invalid task aggregates');
  const seen = new Set();
  const keys = ['energyWh', 'costUsd', 'computeSeconds'];
  const sums = Object.fromEntries(keys.map(key => [key, 0]));
  const complete = Object.fromEntries(keys.map(key => [key, true]));
  let verifiedTasks = 0, firstAttemptSuccesses = 0;
  for (const task of tasks) {
    if (!task || !nonblank(task.taskId) || typeof task.independentlyVerified !== 'boolean' ||
        !count(task.attempts) || task.attempts === 0) throw new TypeError('invalid task aggregate');
    if (seen.has(task.taskId)) throw new TypeError('duplicate task aggregate');
    seen.add(task.taskId);
    for (const key of keys) {
      const v = task[key];
      if (v === null || v === undefined) { complete[key] = false; continue; }
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new TypeError('invalid resource measurement');
      sums[key] += v;
      if (!Number.isFinite(sums[key])) throw new TypeError('invalid resource total');
    }
    if (task.independentlyVerified) {
      verifiedTasks++;
      if (task.attempts === 1) firstAttemptSuccesses++;
    }
  }
  const perSuccess = key => complete[key] && verifiedTasks > 0 ? sums[key] / verifiedTasks : null;
  const perHour = complete.computeSeconds && sums.computeSeconds > 0 ? verifiedTasks / (sums.computeSeconds / 3600) : null;
  return { taskCount: tasks.length, verifiedTasks,
    energyWhPerVerifiedTask: perSuccess('energyWh'), costUsdPerVerifiedTask: perSuccess('costUsd'),
    verifiedTasksPerComputeHour: Number.isFinite(perHour) ? perHour : null,
    firstAttemptSuccessRate: tasks.length ? firstAttemptSuccesses / tasks.length : null,
    measurementCoverage: complete };
}
