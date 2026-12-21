// Validates the durable agent handoff ledger against its JSON Schema, checks
// that the Founder Directive and Founder Decision texts still match their
// recorded SHA-256 values, and checks the ADR folder's structure. Offline,
// no installed dependencies: the small validator in the offline Astra page's
// ASTRA CORE block (agent-network/astra/GLORIFIER-Astra.html) covers the schema
// keywords used by agent-network/agent-handoff-record.schema.json and throws on
// any other keyword.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { loadAstraCore } from '../agent-network/astra/build-astra-page.mjs';

const root = new URL('../', import.meta.url);
const { validate } = await loadAstraCore(root);
const readJson = (path) => JSON.parse(readFileSync(new URL(path, root), 'utf8'));

const schema = readJson('agent-network/agent-handoff-record.schema.json');
const ledger = readJson('docs/operations/agent-handoff-ledger.json');

test('ledger records satisfy the handoff record schema', () => {
  assert.equal(ledger.record_schema, 'agent-network/agent-handoff-record.schema.json');
  assert.ok(Array.isArray(ledger.records) && ledger.records.length > 0);
  ledger.records.forEach((record, i) => {
    assert.deepEqual(validate(record, schema, `records[${i}]`), []);
  });
});

test('handoff ids are unique and supersedes points at an earlier record', () => {
  const ids = ledger.records.map((r) => r.handoff_id);
  assert.equal(new Set(ids).size, ids.length, 'duplicate handoff_id');
  ledger.records.forEach((record, i) => {
    if (record.supersedes) assert.ok(ids.slice(0, i).includes(record.supersedes), `${record.handoff_id} supersedes an unknown record`);
  });
});

test('each recipient appears once per record and never acknowledges for the sender', () => {
  for (const record of ledger.records) {
    const agents = record.to.map((r) => r.agent);
    assert.equal(new Set(agents).size, agents.length, `${record.handoff_id} lists a recipient twice`);
    assert.ok(!agents.includes(record.from), `${record.handoff_id} sends a handoff to its own sender`);
  }
});

test('an acknowledgement without the recipient\'s own reference is rejected', () => {
  const record = structuredClone(ledger.records[0]);
  record.to[0] = { agent: 'dot', acknowledgement: 'ACKNOWLEDGED', acknowledged_at: null, acknowledgement_reference: null, acknowledged_by_identity: null };
  const errors = validate(record, schema);
  assert.ok(errors.some((e) => e.includes('acknowledged_at')), errors.join('\n'));
  assert.ok(errors.some((e) => e.includes('acknowledgement_reference')), errors.join('\n'));
});

test('a delivery attempt is never an acknowledgement', () => {
  const record = structuredClone(ledger.records[0]);
  const attempt = { attempted_at: '2026-12-12T03:00:00Z', attempted_by: 'claude', channel: 'GITHUB_ISSUE_COMMENT', outcome: 'SENT', evidence_reference: 'issue comment' };
  record.to[0] = { agent: 'dot', acknowledgement: 'PENDING', acknowledged_at: null, acknowledgement_reference: null, acknowledged_by_identity: null, delivery_attempts: [attempt] };
  assert.deepEqual(validate(record, schema), [], 'a sent but unacknowledged handoff stays PENDING');
  record.to[0] = { ...record.to[0], acknowledgement: 'ACKNOWLEDGED', acknowledged_at: '2026-12-12T03:01:00Z', acknowledgement_reference: 'issue comment', acknowledged_by_identity: null };
  assert.ok(validate(record, schema).some((e) => e.includes('acknowledged_by_identity')), 'acknowledgement needs the recipient\'s own identity');
  assert.ok(validate({ ...record, to: [{ ...record.to[0], delivery_attempts: [{ ...attempt, outcome: 'DELIVERED' }] }] }, schema).some((e) => e.includes('not in enum')));
  for (const entry of ledger.records.flatMap((r) => r.to)) {
    const sent = (entry.delivery_attempts ?? []).map((a) => a.evidence_reference);
    if (entry.acknowledgement !== 'PENDING') assert.ok(!sent.includes(entry.acknowledgement_reference), `${entry.agent} acknowledgement cites a delivery attempt`);
  }
});

test('a lifecycle state needs a revision and evidence, and BLOCKED needs a named blocker', () => {
  const tested = { ...structuredClone(ledger.records[0]), lifecycle_state: 'TESTED', revision: null, evidence_references: [] };
  const errors = validate(tested, schema);
  assert.ok(errors.some((e) => e.includes('revision')), errors.join('\n'));
  assert.ok(errors.some((e) => e.includes('evidence_references')), errors.join('\n'));
  const blocked = { ...structuredClone(ledger.records[0]), conditions: ['BLOCKED'], blockers: [] };
  assert.ok(validate(blocked, schema).some((e) => e.includes('blockers')));
});

test('INDEPENDENTLY_VERIFIED needs a verifier other than the sender', () => {
  const base = { ...structuredClone(ledger.records[0]), lifecycle_state: 'INDEPENDENTLY_VERIFIED', revision: 'a'.repeat(40), evidence_references: ['ci run'] };
  assert.ok(validate({ ...base, independent_verifier: null }, schema).some((e) => e.includes('independent_verifier')));
  for (const record of ledger.records) {
    if (record.independent_verifier) assert.notEqual(record.independent_verifier, record.from, `${record.handoff_id} verified by its own sender`);
  }
});

test('conditions are not lifecycle states and do not repeat', () => {
  const record = structuredClone(ledger.records[0]);
  assert.ok(validate({ ...record, lifecycle_state: 'BLOCKED' }, schema).some((e) => e.includes('not in enum')));
  assert.ok(validate({ ...record, conditions: ['PENDING', 'PENDING'] }, schema).some((e) => e.includes('unique')));
  assert.ok(validate({ ...record, conditions: ['VERIFIED'] }, schema).some((e) => e.includes('not in enum')));
});

test('unknown fields, bad ids and bad timestamps are rejected', () => {
  const record = { ...structuredClone(ledger.records[0]), handoff_id: 'HO-1', created_at: 'yesterday', note: 'x' };
  const errors = validate(record, schema);
  assert.ok(errors.some((e) => e.includes('handoff_id')));
  assert.ok(errors.some((e) => e.includes('created_at')));
  assert.ok(errors.some((e) => e.includes('unexpected property note')));
});

const companion = readFileSync(new URL('docs/architecture/founder-directive-2026-12-12.md', root), 'utf8');
const sha256Of = (path) => createHash('sha256').update(readFileSync(new URL(path, root))).digest('hex');

test('Founder Directive text matches its recorded SHA-256', () => {
  const recorded = companion.match(/Directive SHA-256:\*\* SHA-256: `([0-9a-f]{64})`/);
  assert.ok(recorded, 'companion document must record the directive SHA-256');
  assert.equal(sha256Of('docs/architecture/founder-directive-2026-12-12.verbatim.txt'), recorded[1], 'directive text changed without a matching, reviewed hash update');
});

test('Founder complete-alignment directive matches its recorded SHA-256', () => {
  const recorded = companion.match(/Complete-alignment SHA-256:\*\* SHA-256: `([0-9a-f]{64})`/);
  assert.ok(recorded, 'companion document must record the complete-alignment SHA-256');
  assert.equal(sha256Of('docs/architecture/founder-directive-2026-12-12-complete-alignment.verbatim.txt'), recorded[1]);
});

test('Founder Decision text matches its recorded SHA-256', () => {
  const recorded = companion.match(/Decision SHA-256:\*\* SHA-256: `([0-9a-f]{64})`/);
  assert.ok(recorded, 'companion document must record the decision SHA-256');
  assert.equal(sha256Of('docs/architecture/founder-decision-2026-12-12-architectural-alignment.verbatim.txt'), recorded[1], 'decision text changed without a matching, reviewed hash update');
});

test('every ADR has the required sections and is listed in the index', () => {
  const sections = ['Context and rationale', 'Decision', 'Alternatives considered', 'Architectural consequences',
    'Governance and sustainability implications', 'Acceptance criteria', 'Approval authority', 'Supersession history'];
  const index = readFileSync(new URL('docs/decisions/README.md', root), 'utf8');
  const adrs = readdirSync(new URL('docs/decisions/', root)).filter((name) => /^ADR-\d{4}-[a-z0-9-]+\.md$/.test(name)).sort();
  assert.ok(adrs.length > 0);
  adrs.forEach((name, i) => {
    assert.ok(name.startsWith(`ADR-${String(i + 1).padStart(4, '0')}-`), `${name} breaks the numbering`);
    const text = readFileSync(new URL(`docs/decisions/${name}`, root), 'utf8');
    assert.ok(text.startsWith(`# ${name.slice(0, 8)}:`), `${name} must start with its identifier`);
    assert.match(text, /\*\*Decision status:\*\* (PROPOSED|ACCEPTED|SUPERSEDED)/, `${name} needs a decision status`);
    let last = -1;
    for (const section of sections) {
      const at = text.indexOf(`\n## ${section}\n`);
      assert.ok(at > last, `${name} needs "## ${section}" in order`);
      last = at;
    }
    assert.ok(index.includes(`(./${name})`), `${name} is missing from docs/decisions/README.md`);
  });
});
