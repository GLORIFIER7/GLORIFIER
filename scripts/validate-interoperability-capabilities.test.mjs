import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { validateInteroperabilityRegistry } from './validate-interoperability-registry.mjs';

const verificationLedger = new URL('../docs/architecture/issue-471-verification-ledger.json', import.meta.url);
const documents = [
  new URL('../docs/architecture/interoperability-capabilities.json', import.meta.url),
  new URL('../docs/architecture/interoperability-capabilities.schema.json', import.meta.url),
  new URL('../docs/architecture/openapi/glorifier-neural-adapter.openapi.json', import.meta.url),
  verificationLedger,
];

const gapRegister = new URL('../docs/architecture/interoperability-gap-register.md', import.meta.url);

test('interoperability registry, schema, and OpenAPI documents are valid JSON', async () => {
  for (const documentUrl of documents) {
    const content = await readFile(documentUrl, 'utf8');
    assert.doesNotThrow(() => JSON.parse(content), `${fileURLToPath(documentUrl)} must contain valid JSON`);
  }
});

const isJsonWhitespace = (character) =>
  character === ' ' || character === '\t' || character === '\n' || character === '\r';

const isJsonDelimiter = (character) =>
  isJsonWhitespace(character) || character === ',' || character === '}' || character === ']';

const skipWhitespace = (source, cursor) => {
  while (cursor.offset < source.length && isJsonWhitespace(source[cursor.offset])) cursor.offset += 1;
};

const readJsonString = (source, cursor) => {
  const start = cursor.offset++;
  while (cursor.offset < source.length) {
    if (source[cursor.offset] === '\\') {
      cursor.offset += 2;
      continue;
    }
    if (source[cursor.offset] === '"') {
      cursor.offset += 1;
      return JSON.parse(source.slice(start, cursor.offset));
    }
    cursor.offset += 1;
  }
  throw new Error('Unterminated JSON string.');
};

const parseJsonArray = (source, cursor, path, duplicates) => {
  cursor.offset += 1;
  skipWhitespace(source, cursor);
  let index = 0;
  if (source[cursor.offset] === ']') {
    cursor.offset += 1;
    return;
  }
  while (cursor.offset < source.length) {
    parseJsonValue(source, cursor, `${path}[${index}]`, duplicates);
    index += 1;
    skipWhitespace(source, cursor);
    if (source[cursor.offset] === ']') {
      cursor.offset += 1;
      return;
    }
    if (source[cursor.offset++] !== ',') throw new Error(`Expected array delimiter at ${cursor.offset}.`);
  }
  throw new Error(`Unterminated JSON array at ${path}.`);
};

const parseJsonObject = (source, cursor, path, duplicates) => {
  cursor.offset += 1;
  skipWhitespace(source, cursor);
  const seen = new Set();
  if (source[cursor.offset] === '}') {
    cursor.offset += 1;
    return;
  }
  while (cursor.offset < source.length) {
    skipWhitespace(source, cursor);
    const key = readJsonString(source, cursor);
    if (seen.has(key)) duplicates.push(`${path}.${key}`);
    seen.add(key);
    skipWhitespace(source, cursor);
    if (source[cursor.offset++] !== ':') throw new Error(`Expected object key delimiter at ${cursor.offset}.`);
    parseJsonValue(source, cursor, `${path}.${key}`, duplicates);
    skipWhitespace(source, cursor);
    if (source[cursor.offset] === '}') {
      cursor.offset += 1;
      return;
    }
    if (source[cursor.offset++] !== ',') throw new Error(`Expected object delimiter at ${cursor.offset}.`);
  }
  throw new Error(`Unterminated JSON object at ${path}.`);
};

const parseJsonValue = (source, cursor, path, duplicates) => {
  skipWhitespace(source, cursor);
  const character = source[cursor.offset];
  if (character === '{') return parseJsonObject(source, cursor, path, duplicates);
  if (character === '[') return parseJsonArray(source, cursor, path, duplicates);
  if (character === '"') {
    readJsonString(source, cursor);
    return;
  }
  const start = cursor.offset;
  while (cursor.offset < source.length && !isJsonDelimiter(source[cursor.offset])) cursor.offset += 1;
  if (cursor.offset === start) throw new Error(`Unexpected JSON token at ${cursor.offset}.`);
};

const findDuplicateJsonKeys = (source) => {
  const cursor = { offset: 0 };
  const duplicates = [];
  parseJsonValue(source, cursor, '$', duplicates);
  skipWhitespace(source, cursor);
  if (cursor.offset !== source.length) throw new Error('Unexpected content after the JSON document.');
  return duplicates;
};

test('interoperability JSON documents do not repeat keys in any nested object', async () => {
  for (const documentUrl of documents) {
    const content = await readFile(documentUrl, 'utf8');
    assert.deepEqual(
      findDuplicateJsonKeys(content),
      [],
      `${fileURLToPath(documentUrl)} must not repeat keys in any JSON object`,
    );
  }
});


test('interoperability gap register reflects merged NEURAL PR and refreshed GLR chain evidence', async () => {
  const content = await readFile(gapRegister, 'utf8');
  assert.ok(content.includes('merged at `2026-11-09T15:46:39Z`'));
  assert.ok(content.includes('main commit `92d209544c02a3bf9c6f45eeb9d459b4a468426b`'));
  assert.ok(!content.includes('PR #83 remains open'));
  assert.ok(!content.includes('existing evidence is from 2026-11-03'));
  assert.ok(content.includes('read-only Alchemy RPC probes were refreshed at `2026-11-09T16:25:54Z`'));
  assert.ok(content.includes('second same-deployer Ethereum GLORIFIER/GLR contract'));
  assert.ok(content.includes('transfer receipts/payment-path evidence'));
  assert.ok(content.includes('current live readiness is therefore NOT VERIFIED'));

  const registry = JSON.parse(await readFile(documents[0], 'utf8'));
  for (const id of [
    'blockchain.ethereum-readonly-transfer-verifier',
    'blockchain.bnb-readonly-transfer-verifier',
    'blockchain.solana-readonly-transfer-verifier',
  ]) {
    const capability = registry.capabilities.find((item) => item.id === id);
    assert.ok(capability, `missing capability ${id}`);
    assert.ok(Array.isArray(capability.evidence), `${id} must expose an evidence array`);
    assert.ok(
      capability.evidence.some((item) => item.kind === 'live-probe' && item.observedAt === '2026-11-09T16:25:54Z'),
      `${id} must retain the refreshed read-only probe evidence`,
    );
  }
});


test('latest production checkpoint reconciles the exact current main deployment without claiming external conformance', async () => {
  const registry = JSON.parse(await readFile(documents[0], 'utf8'));
  const gap = await readFile(gapRegister, 'utf8');
  const evidenceIds = [
    'worker.neural-route-contract',
    'neural.runtime-live-readiness',
    'worker.live-runtime-verification',
    'worker.live-operational-report',
    'worker.production-read-model-release',
  ];

  for (const id of evidenceIds) {
    const capability = registry.capabilities.find((item) => item.id === id);
    assert.ok(capability, `missing capability ${id}`);
    assert.ok(
      capability.evidence.some((item) =>
        item.kind === 'live-probe' &&
        item.reference === 'https://github.com/GLORIFIER7/GLORIFIER/actions/runs/42969134766' &&
        item.targetEnvironment.includes('Worker v1002') &&
        item.notes.includes('038fe738e9fdc5fbbb0472343198c19d75cd7643')),
      `${id} must cite the exact current-main production smoke`,
    );
  }

  const protocol = registry.capabilities.find((item) => item.id === 'protocol.a2a-mcp-adapters');
  assert.equal(protocol.status, 'NOT VERIFIED');
  assert.match(protocol.limitations.join(' '), /external MCP client\/server integration/);
  assert.match(protocol.limitations.join(' '), /A2A 1\.0\.1/);
  assert.match(gap, /Superseding production release and smoke checkpoint — 2026-11-11/);
  assert.ok(gap.includes('Cloudflare Worker `glorifier` version **1002**'));
  assert.match(gap, /Worker-to-NEURAL liveness/);
  assert.match(gap, /MCP was not probed/);
  assert.match(gap, /Issue #471 remains OPEN/);
});


test('fresh independent read-only GLR chain probes are recorded without overstating transfer verification', async () => {
  const registry = JSON.parse(await readFile(documents[0], 'utf8'));
  const observedAt = '2026-11-11T06:53:06Z';
  const expectations = [
    {
      id: 'blockchain.ethereum-readonly-transfer-verifier',
      target: 'Ethereum Mainnet',
      markers: ['eth_chainId returned 0x1', 'eth_blockNumber returned 0x192adf7', 'eth_getCode returned non-empty contract bytecode', 'name=GLORIFIER', 'symbol=GLR', 'decimals=18', 'totalSupply=1000000000000000000000000000 base units (1,000,000,000 GLR)'],
    },
    {
      id: 'blockchain.bnb-readonly-transfer-verifier',
      target: 'BNB Smart Chain Mainnet',
      markers: ['eth_chainId returned 0x38', 'eth_blockNumber returned 0x7ec40ae', 'eth_getCode returned non-empty contract bytecode', 'name=GLORIFIER', 'symbol=GLR', 'decimals=18', 'totalSupply=1000000000000000000000000000 base units (1,000,000,000 GLR)'],
    },
    {
      id: 'blockchain.solana-readonly-transfer-verifier',
      target: 'Solana Mainnet',
      markers: ['mainnet genesis hash', 'getBlockHeight(finalized) returned 446046054', 'getTokenSupply(finalized) returned 1,000,000,000 GLR with 9 decimals', 'Token-2022 mint named GLORIFIER / GLR', 'null mintAuthority', 'null freezeAuthority', 'null metadata-pointer authority', 'null metadata updateAuthority'],
    },
  ];

  for (const expectation of expectations) {
    const capability = registry.capabilities.find((item) => item.id === expectation.id);
    assert.ok(capability, `missing capability ${expectation.id}`);
    assert.ok(Array.isArray(capability.evidence), `${expectation.id} must expose an evidence array`);
    assert.equal(capability.status, 'PARTIALLY VERIFIED',
      'read-only chain reachability and token metadata must not imply a verified transfer/payment path');
    const evidence = capability.evidence.find((item) =>
      item.kind === 'live-probe' && item.observedAt === observedAt);
    assert.ok(evidence, `${expectation.id} must retain the fresh timestamped probe`);
    assert.ok(evidence.targetEnvironment.includes(expectation.target));
    for (const marker of expectation.markers) {
      assert.ok(evidence.notes.includes(marker), `${expectation.id} evidence must include ${marker}`);
    }
    assert.match(evidence.notes, /No signing, transaction, transfer, or state mutation/);
  }
});


test('Issue 471 A2A and NEURAL branch evidence does not promote external capabilities prematurely', async () => {
  const registry = JSON.parse(await readFile(documents[0], 'utf8'));
  const gap = await readFile(gapRegister, 'utf8');
  const protocol = registry.capabilities.find((item) => item.id === 'protocol.a2a-mcp-adapters');
  const neural = registry.capabilities.find((item) => item.id === 'neural.runtime-live-readiness');

  assert.ok(protocol);
  assert.equal(protocol.status, 'NOT VERIFIED');
  assert.ok(protocol.evidence.some((item) =>
    item.kind === 'source' &&
    item.reference === 'https://github.com/GLORIFIER7/GLORIFIER/pull/833' &&
    item.notes.includes('pinned to signed upstream commit 104a7b4ae0d83f65c075e3793e322953a830eaba') &&
    item.notes.includes('no staging host or secret is configured'),
  ));

  assert.ok(neural);
  assert.equal(neural.status, 'DEGRADED');
  assert.ok(neural.evidence.some((item) =>
    item.kind === 'source' &&
    item.reference === 'https://github.com/GLORIFIER7/GLORIFIER/pull/833' &&
    item.notes.includes('explicit federated handoff start transition') &&
    item.notes.includes('no authenticated GLORIFIER-to-NEURAL task'),
  ));

  assert.match(gap, /Issue #471 — A2A \/ NEURAL orchestration source-hardening checkpoint — 2026-11-13/);
  assert.match(gap, /The workflow has \*\*not\*\* been dispatched/);
  assert.match(gap, /The TCK result, authenticated external client handshake, and controlled two-agent task lifecycle remain \*\*NOT VERIFIED\*\*/);
  assert.match(gap, /No owner-authorized Linux host was enrolled/);
  assert.match(gap, /Issue #471 remains OPEN/);
});


test('Issue 471 keeps A2A staging failures separate from diagnostic passes and NOT_APPLICABLE skips', async () => {
  const registry = JSON.parse(await readFile(documents[0], 'utf8'));
  const ledger = JSON.parse(await readFile(verificationLedger, 'utf8'));
  const protocol = registry.capabilities.find((item) => item.id === 'protocol.a2a-mcp-adapters');
  const staging = ledger.capabilities.find((item) => item.id === 'a2a-1.0');
  const job = 'https://github.com/GLORIFIER7/GLORIFIER/actions/runs/49269863527/job/151585044380';
  assert.equal(protocol.status, 'NOT VERIFIED');
  assert.equal(staging.status, 'FAILED');
  assert.deepEqual(staging.tests, { passed: 52, failed: 10, skipped: 199, expected_failures: 2 });
  assert.equal(staging.origin, 'OFFICIAL_STAGING');
  assert.match(staging.remaining_blocker, /upstream fixture disposition/i);
  assert.match(staging.next_executable_action, /exact approved staging release/);
  assert.match(staging.next_executable_action, /confirmed zero-cost capacity/);
  assert.ok(Array.isArray(staging.evidence) && staging.evidence.some((url) => url === job));
  assert.equal(staging.tck_sha, '5e6f37c2d38eb3d7684686243c34d365c83df49b');

  const local = staging.diagnostic;
  assert.equal(local.origin, 'LOCAL_DIAGNOSTIC');
  assert.equal(local.base_sha, '104a7b4ae0d83f65c075e3793e322953a830eaba');
  assert.equal(local.tree_sha, '7eb4f80573402658a44135f368d1c53a6283071b');
  assert.equal(local.reference, 'https://github.com/GLORIFIER7/GLORIFIER/issues/471#issuecomment-7703486225');
  assert.deepEqual(local.tests, { passed: 58, failed: 0, skipped: 204, expected_failures: 1 });
  assert.deepEqual(local.jsonrpc_reference_scenarios, {
    outcome: 'NOT_APPLICABLE', included_in: 'skipped', by_requirement: { 'DM-ART-001': 4, 'DM-MSG-001': 1 },
  });
  const excluded = Object.values(local.jsonrpc_reference_scenarios.by_requirement).reduce((a, b) => a + b, 0);
  assert.equal(local.tests.skipped, staging.tests.skipped + excluded);

  for (const [report, reference] of [[staging, job], [local, local.reference]]) {
    const entries = protocol.evidence.filter((item) => item.reference === reference);
    assert.equal(entries.length, 1);
    const [entry] = entries;
    assert.equal(entry.targetEnvironment, report.origin);
    assert.equal(entry.kind, 'documentation');
    assert.ok(entry.notes.includes(`${report.tests.passed} passed, ${report.tests.failed} failed`));
    if (report.origin === 'OFFICIAL_STAGING') {
      assert.ok(entry.notes.includes(staging.commit_sha));
      assert.ok(entry.notes.includes(staging.workflow_sha));
      assert.ok(entry.notes.includes(staging.tck_sha));
    }
    // A documented result is not qualifying live evidence.
    const claim = { ...protocol, status: 'VERIFIED', evidence: entries, targetEnvironments: [report.origin] };
    const errors = validateInteroperabilityRegistry({ ...registry, capabilities: [claim] });
    assert.ok(errors.some((error) => error.path === 'capabilities[0].evidence'));
  }
});

test('Issue 471 ledger rows agree with the newest runs that the other records name', async () => {
  const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');
  const ledger = JSON.parse(await readFile(verificationLedger, 'utf8'));
  const [matrix, conformance] = await Promise.all([
    read('../docs/INTEROPERABILITY-VERIFICATION-MATRIX.md'),
    read('../docs/architecture/mcp-reference-conformance.md'),
  ]);
  const row = (id) => ledger.capabilities.find((item) => item.id === id);
  const line = (name) => matrix.split('\n').find((text) => text.startsWith(`| ${name}`));
  const tally = ({ passed, failed }) => `${passed} passed, ${failed} failed`;

  // The run that verified the card's signature is the A2A run. One row must not deny what the other records.
  const [staging, card] = [row('a2a-1.0'), row('a2a-cryptographic-identity')];
  assert.match(staging.observation, /signature verification passed/);
  assert.equal(card.status, 'PARTIALLY VERIFIED');
  assert.equal(card.commit_sha, staging.commit_sha);
  assert.ok(card.evidence.includes(staging.evidence[0]));
  assert.match(card.remaining_blocker, /expiry and revocation/);
  assert.ok(line('A2A v1.0 conformance').includes(tally(staging.tests)));
  assert.ok(line('A2A cryptographic identity').includes(staging.evidence[0]));

  const mcp = row('mcp-2026-07-28');
  assert.equal(mcp.status, 'FAILED');
  const result = { passed: mcp.tests.raw_passed, failed: mcp.tests.raw_failed };
  const recorded = conformance.split('\n').find((text) => text.includes(mcp.evidence[0]));
  assert.ok(recorded?.includes(tally(result)), 'the first MCP run must be the one in the conformance record');
  assert.ok(line('MCP 2026-07-28').includes(mcp.evidence[0]));

  // What production served later is its own observation, so nobody reads the staging run as that fresh.
  assert.doesNotMatch(card.observation, /production/i);
  assert.equal(card.later_observation.origin, 'PRODUCTION');
  assert.match(card.observation, /Expiry and revocation of the card key were not tested/);

  // A refreshed row says when it was read. A row without its own time is as old as the ledger.
  for (const item of ledger.capabilities.filter((entry) => entry.observation_time_utc)) {
    assert.ok(Date.parse(item.observation_time_utc) > Date.parse(ledger.observation_time_utc), item.id);
    for (const read of [item, item.later_observation].filter(Boolean)) {
      assert.ok(read.evidence.length > 0, item.id);
      for (const [day] of read.observation.matchAll(/\b20\d{2}-\d{2}-\d{2}\b/g)) {
        assert.ok(day <= read.observation_time_utc.slice(0, 10), `${item.id} tells of ${day}, after its own time`);
      }
    }
    if (item.later_observation) {
      assert.ok(Date.parse(item.later_observation.observation_time_utc) > Date.parse(item.observation_time_utc), item.id);
    }
  }
});

test('Issue 471 staging evidence must be fresh even when the evidence kind qualifies', async (t) => {
  const registry = JSON.parse(await readFile(documents[0], 'utf8'));
  const protocol = registry.capabilities.find((item) => item.id === 'protocol.a2a-mcp-adapters');
  const targetEnvironment = 'Synthetic staging validator fixture';
  const now = Date.parse('2026-12-17T00:00:00.000Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const check = (ageMs) => validateInteroperabilityRegistry({
    ...registry,
    capabilities: [{
      ...protocol,
      scope: 'staging',
      status: 'VERIFIED',
      targetEnvironments: [targetEnvironment],
      evidence: [{
        kind: 'live-probe',
        reference: 'synthetic-fixture-only',
        targetEnvironment,
        observedAt: new Date(now - ageMs).toISOString(),
        notes: 'Synthetic test input, not an actual conformance result.',
      }],
    }],
  });
  const hourMs = 60 * 60 * 1000;
  const limitMs = 24 * hourMs;
  assert.deepEqual(check(hourMs), []);
  assert.deepEqual(check(limitMs), []);
  const expired = check(limitMs + 1);
  assert.deepEqual(expired.map((error) => error.path), ['capabilities[0].evidence']);
  assert.match(expired[0].message, /no older than 24 hours/);
});

test('MCP 2026-07-28 TCK runs are recorded as failed evidence without upgrading conformance', async () => {
  const registry = JSON.parse(await readFile(documents[0], 'utf8'));
  const gap = await readFile(gapRegister, 'utf8');
  const mcp = await readFile(new URL('../docs/architecture/mcp-reference-conformance.md', import.meta.url), 'utf8');
  const protocol = registry.capabilities.find((item) => item.id === 'protocol.a2a-mcp-adapters');

  assert.ok(protocol);
  assert.equal(protocol.status, 'NOT VERIFIED');
  const evidence = protocol.evidence.find((item) =>
    item.reference === 'https://github.com/GLORIFIER7/GLORIFIER/actions/runs/43862723023');
  assert.ok(evidence, 'latest failed official MCP TCK run must be preserved as evidence');
  assert.equal(evidence.kind, 'live-probe');
  assert.equal(evidence.observedAt, '2026-11-16T12:01:15Z');
  assert.match(evidence.notes, /64 passed and 96 failed/);
  assert.match(evidence.notes, /HTTP 429/);
  assert.match(evidence.notes, /run #43860648984/);

  assert.match(mcp, /43862723023/);
  assert.match(mcp, /64 passed, 96 failed/);
  assert.match(mcp, /HTTP 429/);
  assert.match(gap, /MCP 2026-07-28 external TCK execution checkpoint — 2026-11-16/);
  assert.match(gap, /Issue #471 remains OPEN/);
});

test('MCP staging evidence keeps the failed frozen suite separate from the passing diagnostic', async () => {
  const matrix = await readFile(new URL('../docs/INTEROPERABILITY-VERIFICATION-MATRIX.md', import.meta.url), 'utf8');
  const mcp = await readFile(new URL('../docs/architecture/mcp-reference-conformance.md', import.meta.url), 'utf8');
  const modern = matrix.split('\n').find(line => line.startsWith('| MCP 2026-07-28 |'));
  assert.ok(modern);
  assert.match(modern, /FAILED:.*50726891430.*91 passed and 72 failed/);
  assert.match(modern, /50744739874.*diagnostic only/i);

  const checkpoint = mcp.split('## Protected staging MCP evidence — 2026-12-21')[1];
  assert.ok(checkpoint, 'the dated staging evidence must not overwrite historical evidence');
  assert.match(checkpoint, /50726891430[^\n]*91 passed, 72 failed/);
  assert.match(checkpoint, /50744739874[^\n]*Both official suites skipped/);
  assert.match(checkpoint, /13 scenarios \(12 failing\).*not scored/);
  assert.match(checkpoint, /do not subtract/i);
});

test('December 28 operational readbacks preserve the unattended and live acceptance gates', async () => {
  const ledger = JSON.parse(await readFile(verificationLedger, 'utf8'));
  const row = (id) => ledger.capabilities.find(item => item.id === id);
  const native = row('native-digital-me-repair');
  assert.equal(native.status, 'PARTIALLY VERIFIED');
  assert.deepEqual(native.later_observation.tests, {
    eligible_missions: 0, execution_authorized: false, publication_authorized: false,
    fully_verified: false, publication_jobs_skipped: 4,
  });
  assert.ok(native.later_observation.evidence.some(ref => ref.endsWith('issuecomment-8135042881')));
  assert.match(native.next_executable_action, /Do not duplicate the request/);
  assert.equal(row('general-purpose-autonomous-execution').status, 'BLOCKED');
  assert.equal(row('deployment-parity').status, 'BLOCKED');
  assert.match(row('deployment-parity').later_observation.observation, /not a fresh Worker deployment observation/);
  assert.equal(row('linux-host-and-neural').status, 'BLOCKED');
  assert.match(row('linux-host-and-neural').later_observation.observation, /not real HTTPS owner enrollment/);
  assert.equal(row('ci-cd-and-recovery').later_observation.tests.skipped_recovery_observer, 1);
  assert.equal(row('ci-cd-and-recovery').status, 'PARTIALLY VERIFIED');
  assert.deepEqual(row('automated-frontend-e2e').later_observation.tests, { passed: 3, skipped: 0 });
  assert.equal(row('external-quality-synchronization').status, 'PARTIALLY VERIFIED');
  assert.equal(row('mcp-2026-07-28').status, 'FAILED');
  assert.equal(row('a2a-1.0').status, 'FAILED');
});

test('Issue 471 ledger rows use the agreed status words, and local evidence alone never verifies a capability', async () => {
  const ledger = JSON.parse(await readFile(verificationLedger, 'utf8'));
  const words = ['FULLY VERIFIED', 'VERIFIED', 'PARTIALLY VERIFIED', 'IMPLEMENTED BUT NOT VERIFIED', 'FAILED', 'BLOCKED', 'NOT OBSERVABLE'];
  const ids = ledger.capabilities.map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length, 'a capability is listed twice');
  for (const item of ledger.capabilities) {
    assert.ok(words.includes(item.status), `${item.id}: ${item.status}`);
    const local = [item, item.local_acceptance].filter((read) => read?.origin === 'LOCAL_ISOLATED');
    if (item.local_acceptance) assert.equal(item.local_acceptance.origin, 'LOCAL_ISOLATED', item.id);
    for (const read of local) {
      assert.match(read.commit_sha, /^[0-9a-f]{40}$/, item.id);
      assert.ok(read.evidence.length > 0 && read.tests, item.id);
    }
    for (const reading of [item, item.current_observation, item.local_acceptance]) {
      if (reading?.observation_time_utc) assert.ok(Date.parse(reading.observation_time_utc) <= Date.now(), `${item.id}: a reading cannot lie in the future`);
    }
    // An older reading stays in place; a newer one stands beside it with its own time and evidence.
    if (item.current_observation) {
      const older = item.later_observation ?? item;
      assert.ok(Date.parse(item.current_observation.observation_time_utc) > Date.parse(older.observation_time_utc), item.id);
      assert.ok(item.current_observation.evidence.length > 0, item.id);
    }
    if (item.origin === 'LOCAL_ISOLATED') assert.ok(!item.status.endsWith('VERIFIED') || /^(PARTIALLY|IMPLEMENTED)/.test(item.status), item.id);
  }
});
