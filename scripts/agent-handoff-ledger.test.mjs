// Validates the durable agent handoff ledger against its JSON Schema and checks
// that the Founder Directive text still matches its recorded SHA-256. Offline,
// no installed dependencies: a small validator covers the schema keywords used
// by agent-network/agent-handoff-record.schema.json.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const readJson = (path) => JSON.parse(readFileSync(new URL(path, root), 'utf8'));

const schema = readJson('agent-network/agent-handoff-record.schema.json');
const ledger = readJson('docs/operations/agent-handoff-ledger.json');

const SUPPORTED = new Set([
  '$schema', 'title', 'description', 'type', 'required', 'properties', 'additionalProperties',
  'enum', 'const', 'pattern', 'minLength', 'maxLength', 'minItems', 'items', '$ref', 'allOf',
  'if', 'then', 'format', '$defs',
]);
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function resolve(node) {
  if (!node.$ref) return node;
  const prefix = '#/$defs/';
  assert.ok(node.$ref.startsWith(prefix), `unsupported $ref ${node.$ref}`);
  return schema.$defs[node.$ref.slice(prefix.length)];
}

function validate(value, node, path = '$', errors = []) {
  node = resolve(node);
  for (const key of Object.keys(node)) {
    assert.ok(SUPPORTED.has(key), `schema keyword ${key} at ${path} is not covered by this test`);
  }
  if (node.type) {
    const allowed = [node.type].flat();
    if (!allowed.includes(typeOf(value))) {
      errors.push(`${path}: expected ${allowed.join('|')}, got ${typeOf(value)}`);
      return errors;
    }
  }
  if ('const' in node && value !== node.const) errors.push(`${path}: must equal ${node.const}`);
  if (node.enum && !node.enum.includes(value)) errors.push(`${path}: ${JSON.stringify(value)} not in enum`);
  if (typeof value === 'string') {
    if (node.minLength !== undefined && value.length < node.minLength) errors.push(`${path}: too short`);
    if (node.maxLength !== undefined && value.length > node.maxLength) errors.push(`${path}: too long`);
    if (node.pattern && !new RegExp(node.pattern).test(value)) errors.push(`${path}: does not match ${node.pattern}`);
    if (node.format === 'date-time' && (!DATE_TIME.test(value) || Number.isNaN(Date.parse(value)))) {
      errors.push(`${path}: not an RFC 3339 date-time`);
    }
  }
  if (Array.isArray(value)) {
    if (node.minItems !== undefined && value.length < node.minItems) errors.push(`${path}: needs at least ${node.minItems} item(s)`);
    if (node.items) value.forEach((item, i) => validate(item, node.items, `${path}[${i}]`, errors));
  }
  if (typeOf(value) === 'object') {
    for (const key of node.required ?? []) {
      if (!(key in value)) errors.push(`${path}: missing ${key}`);
    }
    for (const [key, child] of Object.entries(value)) {
      const sub = node.properties?.[key];
      if (sub) validate(child, sub, `${path}.${key}`, errors);
      else if (node.additionalProperties === false && node.properties) errors.push(`${path}: unexpected property ${key}`);
    }
  }
  for (const part of node.allOf ?? []) {
    if (part.if && validate(value, part.if, path, []).length === 0 && part.then) validate(value, part.then, path, errors);
  }
  return errors;
}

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
  record.to[0] = { agent: 'dot', acknowledgement: 'ACKNOWLEDGED', acknowledged_at: null, acknowledgement_reference: null };
  const errors = validate(record, schema);
  assert.ok(errors.some((e) => e.includes('acknowledged_at')), errors.join('\n'));
  assert.ok(errors.some((e) => e.includes('acknowledgement_reference')), errors.join('\n'));
});

test('VERIFIED needs evidence and BLOCKED needs a named blocker', () => {
  const verified = { ...structuredClone(ledger.records[0]), status: 'VERIFIED', evidence_references: [] };
  assert.ok(validate(verified, schema).some((e) => e.includes('evidence_references')));
  const blocked = { ...structuredClone(ledger.records[0]), status: 'BLOCKED', blockers: [] };
  assert.ok(validate(blocked, schema).some((e) => e.includes('blockers')));
});

test('unknown fields, bad ids and bad timestamps are rejected', () => {
  const record = { ...structuredClone(ledger.records[0]), handoff_id: 'HO-1', created_at: 'yesterday', note: 'x' };
  const errors = validate(record, schema);
  assert.ok(errors.some((e) => e.includes('handoff_id')));
  assert.ok(errors.some((e) => e.includes('created_at')));
  assert.ok(errors.some((e) => e.includes('unexpected property note')));
});

test('Founder Directive text matches its recorded SHA-256', () => {
  const text = readFileSync(new URL('docs/architecture/founder-directive-2026-12-12.verbatim.txt', root));
  const digest = createHash('sha256').update(text).digest('hex');
  const companion = readFileSync(new URL('docs/architecture/founder-directive-2026-12-12.md', root), 'utf8');
  const recorded = companion.match(/SHA-256: `([0-9a-f]{64})`/);
  assert.ok(recorded, 'companion document must record the directive SHA-256');
  assert.equal(digest, recorded[1], 'directive text changed without a matching, reviewed hash update');
});
