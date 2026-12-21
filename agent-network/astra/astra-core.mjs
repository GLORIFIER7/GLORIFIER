// Shared by the ledger tests, the offline CLI and the offline browser view.
// Only the repository schema is trusted. Never resolve references from an input file.
const SUPPORTED = new Set([
  '$schema', 'title', 'description', 'type', 'required', 'properties', 'additionalProperties',
  'enum', 'const', 'pattern', 'minLength', 'maxLength', 'minItems', 'items', '$ref', 'allOf',
  'if', 'then', 'format', '$defs', 'contains', 'uniqueItems',
]);
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function resolve(node, schema) {
  if (!node.$ref) return node;
  const prefix = '#/$defs/';
  if (!node.$ref.startsWith(prefix)) throw new Error('Unsupported schema reference');
  return schema.$defs[node.$ref.slice(prefix.length)];
}

export function validate(value, node, path = '$', errors = [], schema = node) {
  node = resolve(node, schema);
  for (const key of Object.keys(node)) {
    if (!SUPPORTED.has(key)) throw new Error(`Unsupported schema keyword ${key}`);
  }
  if (node.type) {
    const allowed = [node.type].flat();
    if (!allowed.includes(typeOf(value))) {
      errors.push(`${path}: expected ${allowed.join('|')}, got ${typeOf(value)}`);
      return errors;
    }
  }
  if ('const' in node && value !== node.const) errors.push(`${path}: must equal ${node.const}`);
  if (node.enum && !node.enum.includes(value)) errors.push(`${path}: value not in enum`);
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
    if (node.items) value.forEach((item, i) => validate(item, node.items, `${path}[${i}]`, errors, schema));
    if (node.uniqueItems && new Set(value.map((v) => JSON.stringify(v))).size !== value.length) errors.push(`${path}: items must be unique`);
    if (node.contains && !value.some((item) => validate(item, node.contains, path, [], schema).length === 0)) errors.push(`${path}: no item matches contains`);
  }
  if (typeOf(value) === 'object') {
    for (const key of node.required ?? []) {
      if (!Object.hasOwn(value, key)) errors.push(`${path}: missing ${key}`);
    }
    for (const [key, child] of Object.entries(value)) {
      const sub = Object.hasOwn(node.properties ?? {}, key) ? node.properties[key] : undefined;
      if (sub) validate(child, sub, `${path}.${key}`, errors, schema);
      else if (node.additionalProperties === false && node.properties) errors.push(`${path}: unexpected property ${key}`);
    }
  }
  for (const part of node.allOf ?? []) {
    if (part.if && validate(value, part.if, path, [], schema).length === 0 && part.then) validate(value, part.then, path, errors, schema);
  }
  return errors;
}

export const LEDGER_MAX_BYTES = 2 * 1024 * 1024;
export const SCHEMA_PATH = 'agent-network/agent-handoff-record.schema.json';

// Parse bounded, UTF-8 repository files. Comparing the token stream also rejects
// duplicate or escaped field names before any partial handoff is returned.
export function parseDocument(bytes, limit = LEDGER_MAX_BYTES) {
  if (!(bytes instanceof Uint8Array) || bytes.length > limit) throw new Error('Invalid size');
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const value = JSON.parse(raw, (_, field) => {
    if (typeof field === 'string' && /[\uD800-\uDFFF]/u.test(field)) throw new Error('Invalid Unicode');
    return field;
  });
  const tokens = raw.replace(/"(?:[^"\\]|\\.)*"|[ \t\r\n]+/g, part => part.startsWith('"') ? part : '');
  if (JSON.stringify(value) !== tokens) throw new Error('Ambiguous JSON');
  return value;
}

function checkRecipients(record) {
  const seen = new Set([record.from]);
  for (const entry of record.to) {
    if (seen.has(entry.agent)) throw new Error('Ambiguous recipient');
    seen.add(entry.agent);
    const ref = entry.acknowledgement_reference;
    if (entry.acknowledgement === 'PENDING') {
      if ([ref, entry.acknowledged_at, entry.acknowledged_by_identity].some(v => v != null)) {
        throw new Error('Conflicting recipient status');
      }
    } else if (!ref.trim() || !entry.acknowledged_by_identity.trim() ||
        entry.delivery_attempts?.some(attempt => attempt.evidence_reference.trim() === ref.trim())) {
      throw new Error('Missing independent acknowledgement reference');
    }
  }
  if (record.independent_verifier === record.from) throw new Error('Self verification');
}

// This projection is a local reading aid. It neither authenticates a sender nor
// authorizes an action. Resolve supersession across ALL recipients before scoping.
export function projectHandoffs(bytes, schema, recipient) {
  const doc = parseDocument(bytes);
  if (doc?.schema_version !== '1.0' || doc.record_schema !== SCHEMA_PATH ||
      !Array.isArray(doc.records) || !doc.records.length ||
      Object.keys(doc).some(k => !['schema_version', 'record_schema', 'description', 'records'].includes(k)) ||
      (Object.hasOwn(doc, 'description') && typeof doc.description !== 'string')) {
    throw new Error('Invalid ledger');
  }
  const ids = new Set();
  const replaced = new Set();
  for (const record of doc.records) {
    if (validate(record, schema).length) throw new Error('Invalid handoff');
    checkRecipients(record);
    if (ids.has(record.handoff_id)) throw new Error('Duplicate handoff');
    if (record.supersedes) {
      if (!ids.has(record.supersedes) || replaced.has(record.supersedes)) throw new Error('Ambiguous history');
      replaced.add(record.supersedes);
    }
    ids.add(record.handoff_id);
  }
  const handoffs = [];
  for (const record of doc.records) {
    if (replaced.has(record.handoff_id) || record.kind === 'EXECUTION_RECEIPT' ||
        record.conditions.includes('NOT_APPLICABLE')) continue;
    const entry = record.to.find(item => item.agent === recipient);
    if (!entry || entry.acknowledgement === 'DECLINED') continue;
    // Deliberately omit the other recipients, identities and delivery attempts.
    handoffs.push({
      id: record.handoff_id, kind: record.kind, subject: record.subject,
      acknowledgement: entry.acknowledgement, recorded_state: record.lifecycle_state,
      conditions: record.conditions, revision: record.revision ?? null,
      source: record.source_reference, criteria: record.acceptance_criteria,
      evidence: record.evidence_references ?? [], blockers: record.blockers ?? [],
      proposed_next_step: record.next_action ?? null,
    });
  }
  return { records_checked: ids.size, handoffs };
}
