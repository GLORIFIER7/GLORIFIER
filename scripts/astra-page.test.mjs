// Offline checks for the Astra role page. Astra is an offline, read-only role
// with no model, no permissions and $0 cost. Its page holds the shared handoff
// validator; agent-network/astra/build-astra-page.mjs keeps the page's ledger
// projection, schema and CSP hashes in step with the repository. No network,
// no installed packages.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  contextOf, LEDGER_PATH, loadAstraCore, moduleScript, PAGE_PATH, renderAstraPage, SCHEMA_PATH, sha256Source, styleSheet,
} from '../agent-network/astra/build-astra-page.mjs';

const root = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root));
const schema = JSON.parse(read(SCHEMA_PATH).toString('utf8'));
const ledgerBytes = read(LEDGER_PATH);
const ledger = JSON.parse(ledgerBytes.toString('utf8'));
const page = read(PAGE_PATH).toString('utf8');
const encode = (value) => new TextEncoder().encode(JSON.stringify(value));
const { parseDocument, projectHandoffs, validate } = await loadAstraCore(root);

test('the committed page matches what the generator builds from the repository', async () => {
  assert.equal(page, await renderAstraPage(root),
    `${PAGE_PATH} is stale. Run: node agent-network/astra/build-astra-page.mjs --write`);
});

test('the Content-Security-Policy hashes match the only script and style element', () => {
  const csp = page.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
  assert.ok(csp, 'page needs a Content-Security-Policy meta element');
  const sources = (directive) => csp[1].match(new RegExp(`${directive} ([^;]+)`))[1].trim().split(/\s+/);
  assert.deepEqual(sources('script-src'), [`'${sha256Source(moduleScript(page))}'`]);
  assert.deepEqual(sources('style-src'), [`'${sha256Source(styleSheet(page))}'`]);
  assert.ok(!csp[1].includes('unsafe-'), 'no unsafe-inline or unsafe-eval source');
  assert.doesNotMatch(page, /\sstyle\s*=/i, 'inline style attributes would be blocked by the CSP');
  for (const directive of ["default-src 'none'", "connect-src 'none'", "form-action 'none'", "base-uri 'none'"]) {
    assert.ok(csp[1].includes(directive), `CSP needs ${directive}`);
  }
  const tags = [...page.matchAll(/<script\b[^>]*>/gi)].map((match) => match[0]);
  assert.deepEqual(tags, ['<script id="context" type="application/json">', '<script type="module">'],
    'only the JSON context and the hashed module script may appear');
  assert.doesNotMatch(page, /\son[a-z]+\s*=/i, 'inline event handlers would be blocked by the CSP');
  assert.doesNotMatch(page, /\b(?:src|href)\s*=\s*"(?:https?:)?\/\//i, 'the page loads nothing from the network');
});

test('every file input has an accessible label', () => {
  for (const input of page.match(/<input\b[^>]*>/g) ?? []) assert.match(input, /\saria-label="[^"]+"/, input);
});

test('the embedded context is the repository ledger, schema and Astra role', () => {
  const context = contextOf(page);
  assert.deepEqual(context.schema, schema);
  assert.equal(context.brief.ledger_sha256, createHash('sha256').update(ledgerBytes).digest('hex'));
  assert.equal(context.brief.records_checked, ledger.records.length);
  assert.deepEqual(context.brief.handoffs, projectHandoffs(new Uint8Array(ledgerBytes), schema, 'astra').handoffs);
  const { role } = context.brief;
  assert.equal(role.id, 'astra');
  assert.equal(role.operating_mode, 'OFFLINE_READ_ONLY');
  assert.equal(role.cost_limit_usd, 0);
  assert.equal(role.provider, null);
  assert.equal(role.model, null);
  assert.deepEqual(role.permissions, []);
  assert.equal(role.execution_authorized, false);
  assert.equal(role.verification_status, 'NOT VERIFIED');
  for (const path of role.references) assert.ok(existsSync(new URL(path, root)), `role reference ${path} does not exist`);
});

test('astra never acknowledges in the repository ledger, because it has no attributable identity', () => {
  for (const entry of ledger.records.flatMap((r) => r.to).filter((e) => e.agent === 'astra')) {
    assert.equal(entry.acknowledgement, 'PENDING');
  }
  assert.ok(ledger.records.every((r) => r.from !== 'astra' && r.independent_verifier !== 'astra'), 'astra cannot send or verify');
});

test('the shared validator counts code points and rejects impossible dates', () => {
  const at = (value) => validate(value, { type: 'string', format: 'date-time' });
  for (const ok of ['2024-02-29T00:00:00Z', '2026-12-21T23:59:59.5+07:00', '2026-04-30T10:00:00-05:30']) assert.deepEqual(at(ok), [], ok);
  for (const bad of ['2026-02-29T00:00:00Z', '2026-02-30T00:00:00Z', '2026-04-31T10:00:00+07:00', '2026-12-21T24:00:00Z',
    '2026-13-01T00:00:00Z', '2026-00-10T00:00:00Z', '2026-12-21T10:00:00+24:00', '2026-12-21 10:00:00Z']) assert.notDeepEqual(at(bad), [], bad);
  const emoji = '\u{1F680}'.repeat(200);
  assert.deepEqual(validate(emoji, { type: 'string', maxLength: 200 }), [], '200 code points fit a 200 limit');
  assert.notDeepEqual(validate(emoji + 'x', { type: 'string', maxLength: 200 }), []);
  assert.notDeepEqual(validate('', { type: 'string', minLength: 1 }), []);
});

function record(id, to, extra = {}) {
  return {
    ...structuredClone(ledger.records[0]),
    handoff_id: id,
    from: 'founder',
    subject: `Subject ${id}`,
    to: to.map(([agent, acknowledgement = 'PENDING']) => (acknowledgement === 'PENDING'
      ? { agent, acknowledgement, acknowledged_at: null, acknowledgement_reference: null, acknowledged_by_identity: null }
      : { agent, acknowledgement, acknowledged_at: '2026-12-21T00:00:00Z', acknowledgement_reference: `ref ${id} ${agent}`, acknowledged_by_identity: `${agent} identity` })),
    supersedes: null,
    ...extra,
  };
}

const fixture = (records) => encode({ ...ledger, records });

test('the projection shows only current handoffs addressed to astra', () => {
  const records = [
    record('HO-20261221-001', [['astra'], ['claude']]),
    record('HO-20261221-002', [['claude']]),
    record('HO-20261221-003', [['astra']]),
    record('HO-20261221-004', [['astra']], { supersedes: 'HO-20261221-003' }),
    record('HO-20261221-005', [['astra', 'DECLINED']]),
    record('HO-20261221-006', [['astra']], { kind: 'EXECUTION_RECEIPT' }),
    record('HO-20261221-007', [['astra']], { conditions: ['NOT_APPLICABLE'] }),
    record('HO-20261221-008', [['codex'], ['astra', 'ACKNOWLEDGED']]),
  ];
  const result = projectHandoffs(fixture(records), schema, 'astra');
  assert.equal(result.records_checked, records.length);
  assert.deepEqual(result.handoffs.map((h) => h.id), ['HO-20261221-001', 'HO-20261221-004', 'HO-20261221-008']);
  assert.deepEqual(result.handoffs.map((h) => h.acknowledgement), ['PENDING', 'PENDING', 'ACKNOWLEDGED']);
  const text = JSON.stringify(result);
  for (const hidden of ['claude', 'codex', 'identity', 'delivery_attempts', 'ref HO-']) {
    assert.ok(!text.includes(hidden), `projection must not expose ${hidden}`);
  }
});

test('the projection rejects invalid, ambiguous or self-acknowledged ledgers', () => {
  const ok = record('HO-20261221-001', [['astra']]);
  const cases = {
    'invalid record': [{ ...ok, handoff_id: 'HO-1' }],
    'duplicate id': [ok, ok],
    'unknown supersedes': [record('HO-20261221-002', [['astra']], { supersedes: 'HO-20261221-009' })],
    'recipient is sender': [record('HO-20261221-003', [['founder']])],
    'pending with a reference': [{ ...ok, to: [{ ...ok.to[0], acknowledgement_reference: 'x' }] }],
  };
  for (const [name, records] of Object.entries(cases)) {
    assert.throws(() => projectHandoffs(fixture(records), schema, 'astra'), Error, name);
  }
  const duplicateKey = new TextEncoder().encode('{"schema_version":"1.0","schema_version":"1.0"}');
  assert.throws(() => parseDocument(duplicateKey), /Ambiguous JSON/);
  assert.throws(() => projectHandoffs(encode({ ...ledger, extra: true }), schema, 'astra'), /Invalid ledger/);
});

test('the generator refuses an invalid ledger or an extra script', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'astra-page-'));
  try {
    for (const path of [PAGE_PATH, SCHEMA_PATH]) {
      cpSync(new URL(path, root), join(dir, path), { recursive: true });
    }
    mkdirSync(join(dir, 'docs/operations'), { recursive: true });
    const tempRoot = pathToFileURL(dir + '/');
    writeFileSync(join(dir, LEDGER_PATH), ledgerBytes);
    assert.equal(await renderAstraPage(tempRoot), page);
    writeFileSync(join(dir, LEDGER_PATH), JSON.stringify({ ...ledger, records: [{ ...ledger.records[0], to: [] }] }));
    await assert.rejects(renderAstraPage(tempRoot), /Invalid handoff/);
    writeFileSync(join(dir, LEDGER_PATH), ledgerBytes);
    writeFileSync(join(dir, PAGE_PATH), page.replace('</body>', '<SCRIPT >alert(1)</SCRIPT >\n</body>'));
    await assert.rejects(renderAstraPage(tempRoot), /may hold only/, 'an extra script in any letter case is refused');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
