// Host-only, offline Digital Me adapter. No request-supplied executable, keys,
// endpoints, clock, policy or archive. Use a trusted read-only installation.
import { spawnSync } from 'node:child_process';
import { createHash, KeyObject, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validateRuntimeSecurityEvidence } from '../../src/lib/governance/outcome-evidence-gates.ts';
import { readAssuranceEvidence, storeRuntimeObservation } from './assurance-archive.mjs';

const executable = fileURLToPath(new URL('../../native/target/release/glorifier-assurance', import.meta.url));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = value => Buffer.from(JSON.stringify(value));
const controls = ['egress', 'tools', 'audit', 'stop'];
const boundary = Object.freeze({ executionAuthorized: false, publicationAuthorized: false, repairClosed: false });
const requireValid = ok => { if (!ok) throw new Error('ASSURANCE_REFUSED'); };

function exact(value, keys) {
  requireValid(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && Object.keys(value).every((k, i) => k === keys[i]));
}

// Sign the compact report with a role-specific context. The second signer
// independently measures the controls and binds the exact signed first report.
function authenticate(signed, key, role, firstDigest) {
  exact(signed, ['report', 'signature']);
  const { report, signature } = signed;
  exact(report, ['scope', 'observedAtMs', 'checks']);
  exact(report.scope, ['repository', 'asset', 'environment', 'runtime', 'revision', 'challenge', 'prior']);
  exact(report.checks, controls);
  requireValid(['test', 'staging', 'production'].includes(report.scope.environment) &&
    controls.every(name => ['pass', 'fail', 'unknown'].includes(report.checks[name])) &&
    Number.isSafeInteger(report.observedAtMs) &&
    typeof signature === 'string' && /^[a-f0-9]{128}$/.test(signature));
  const message = Buffer.concat([Buffer.from('glorifier-runtime/v1\n' + role + '\n' + firstDigest + '\n'), encode(report)]);
  requireValid(verify(null, message, key, Buffer.from(signature, 'hex')));
  return report;
}

function authenticateBundle(bytes, monitorKey, independentKey) {
  requireValid(bytes.length > 0 && bytes.length <= 8192);
  const bundle = JSON.parse(bytes.toString('utf8'));
  // Exact round trip refuses duplicate keys, lossy numbers and invalid UTF-8.
  requireValid(encode(bundle).equals(bytes));
  exact(bundle, ['monitor', 'independent']);
  const monitor = authenticate(bundle.monitor, monitorKey, 'monitor', '-');
  const independent = bundle.independent === null ? null :
    authenticate(bundle.independent, independentKey, 'independent', digest(encode(bundle.monitor)));
  return { monitor, independent, monitorDigest: digest(encode(bundle.monitor)) };
}

function compare(expected, current, baseline, nativeSha256) {
  // The deployment supplies the independently pinned binary digest. Protect the
  // installation and all its parents from writes throughout this operation.
  requireValid(digest(readFileSync(executable)) === nativeSha256);
  const pair = item => item && ({ monitor: item.monitor, independent: item.independent });
  const child = spawnSync(executable, [], {
    input: encode({ expected, current: pair(current), baseline: pair(baseline), nowMs: Date.now() }),
    shell: false, env: {}, timeout: 2000, killSignal: 'SIGKILL', maxBuffer: 4096,
  });
  requireValid(!child.error && child.status === 0 && !child.signal);
  const result = JSON.parse(child.stdout.toString('utf8'));
  exact(result, ['failed', 'unknown', 'disagreements', 'retestMatched']);
  for (const list of [result.failed, result.unknown, result.disagreements]) {
    requireValid(Array.isArray(list) && list.length <= controls.length && list.every(k => controls.includes(k)));
  }
  requireValid(typeof result.retestMatched === 'boolean');
  return result;
}

function project(current, result, evidenceBundleSha256) {
  const { monitor, independent } = current;
  const pass = name => monitor.checks[name] === 'pass' && independent?.checks[name] === 'pass' &&
    !result.failed.includes(name) && !result.unknown.includes(name) && !result.disagreements.includes(name);
  const ref = name => 'sha256:' + evidenceBundleSha256 + '#/monitor/report/checks/' + name;
  const metadataGate = validateRuntimeSecurityEvidence({
    environment: monitor.scope.environment, runtimeIdentity: 'sha256:' + monitor.scope.runtime,
    defaultDenyEgressReportRef: ref('egress'), deniedEgressTestPassed: pass('egress'),
    toolAllowlistReportRef: ref('tools'), unauthorizedToolDenied: pass('tools'),
    auditTrailReportRef: ref('audit'), auditTrailComplete: pass('audit'),
    operatorStopReportRef: ref('stop'), operatorStopPassed: pass('stop'),
    evidenceBundleSha256,
  });
  const matched = controls.every(pass);
  requireValid(result.retestMatched === (matched && monitor.scope.prior !== '-'));
  return {
    ...boundary, ...result,
    // The existing GEAS predicate is a metadata completeness check, not
    // an independent sensor, deployment attestation or authority grant.
    // Never promote even authenticated synthetic production labels to VERIFIED.
    metadataGateSatisfied: metadataGate.status === 'VERIFIED',
    gate: { status: 'NOT VERIFIED',
      failedChecks: [...metadataGate.failedChecks, 'independent_runtime_attestation_unavailable'],
      evidenceBundleSha256 },
    status: result.failed.length ? 'ALERT' : matched ? 'CORROBORATED' : 'INCOMPLETE',
    environment: monitor.scope.environment, revision: monitor.scope.revision,
    observedAtMs: monitor.observedAtMs, evidenceBundleSha256,
    binding: { challenge: monitor.scope.challenge, monitorDigest: current.monitorDigest,
      evidenceBundleSha256, complete: independent !== null },
  };
}

/**
 * Create one read-only assessment for an owner-allowlisted asset and challenge.
 * The trusted host binds expected to an authorized observation and supplies
 * independently enrolled public keys. Only the returned function accepts data.
 */
export function createRuntimeAssessment({ expected, monitorKey, independentKey, directory, nativeSha256 }) {
  const scope = structuredClone(expected);
  for (const key of [monitorKey, independentKey]) {
    requireValid(key instanceof KeyObject && key.type === 'public' && key.asymmetricKeyType === 'ed25519');
  }
  requireValid(!monitorKey.equals(independentKey) && typeof nativeSha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(nativeSha256));
  return bytes => {
    let reason = 'INVALID_EVIDENCE';
    try {
      requireValid(Buffer.isBuffer(bytes) && bytes.length <= 8192);
      const copy = Buffer.from(bytes);
      const current = authenticateBundle(copy, monitorKey, independentKey);
      reason = 'BASELINE_UNAVAILABLE';
      const baseline = scope.prior === '-' ? null :
        authenticateBundle(readAssuranceEvidence(directory, scope.prior), monitorKey, independentKey);
      reason = 'NATIVE_CHECK_REFUSED';
      const result = compare(scope, current, baseline, nativeSha256);
      reason = 'ARCHIVE_UNAVAILABLE_OR_CONFLICT';
      const receipt = storeRuntimeObservation(directory, scope.challenge, current.monitorDigest,
        current.independent !== null, copy);
      reason = 'GATE_REFUSED';
      const now = Date.now();
      requireValid(now >= (current.independent ?? current.monitor).observedAtMs &&
        now - current.monitor.observedAtMs <= 900_000);
      return project(current, result, receipt);
    } catch {
      return { ...boundary, status: 'REJECTED', reason, gate: { status: 'NOT VERIFIED' } };
    }
  };
}

// Opt-in host-only bridge to the centrally locked provenance adapter. The
// caller supplies the already authorized ledger and any previously retained
// event anchor. Local evidence is retained even on a refused/uncertain write.
// Never retry automatically or treat a digest reservation as live verification.
export function createPersistedRuntimeAssessment(options, persistBinding) {
  requireValid(typeof persistBinding === 'function');
  const assess = createRuntimeAssessment(options);
  return async (bytes, retainedAnchor) => {
    const result = assess(bytes);
    if (result.status === 'REJECTED') return result;
    try {
      const receipt = await persistBinding(result.binding, retainedAnchor);
      requireValid(receipt && receipt.phase === (result.binding.complete ? 'pair' : 'monitor') &&
        typeof receipt.eventHash === 'string' && /^[a-f0-9]{64}$/.test(receipt.eventHash) &&
        /[1-9a-f]/.test(receipt.eventHash) &&
        typeof receipt.retainedAnchorMatched === 'boolean');
      // The async ledger step must not turn expired observations into current evidence.
      const now = Date.now();
      requireValid(now >= result.observedAtMs && now - result.observedAtMs <= 900_000);
      return { ...result, provenance: { phase: receipt.phase, eventHash: receipt.eventHash,
        retainedAnchorMatched: receipt.retainedAnchorMatched } };
    } catch {
      return { ...result, status: 'REJECTED', reason: 'PROVENANCE_REFUSED_OR_UNCERTAIN',
        gate: { status: 'NOT VERIFIED' } };
    }
  };
}
