import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { REA, assessReaDiscovery } from '../src/rea-capability.mjs';
import { reviewReaEvidence } from '../src/rea-evidence.mjs';

// Synthetic, independently generated with Python. The tiny archive holds one comment.
const sample = Buffer.from('BAAAADgAAAA0AAAAMAAAAHsiZmlsZXMiOnsic2FtcGxlLmpzIjp7Im9mZnNldCI6IjAiLCJzaXplIjoyOX19fS8vIEdMT1JJRklFUiBvZmZsaW5lIGZpeHR1cmUK', 'base64');
const record = readFileSync(new URL('fixtures/rea-js-v2.json', import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const host = Object.freeze({
  enabled: true, ownerAuthorized: true, isolationVerified: true, integrityVerified: true,
  credentialsAbsent: true, networkDisabled: true, zeroCostVerified: true,
  packageVersion: '7.1.0', sourceSha: 'ec47190da03da0f7022cb23c2f8bcf3c95c120a9',
  observedAt: '2026-12-31T02:04:06.000Z', artifactFormat: 'asar', artifactBytes: 93,
  artifactSha256: '41e06abdb8f0767b8ddf646756d1d7a1f437da7d63ab1d6cbe449e6608c3d7a0',
  recordSha256: '803159e3615fd6713d22d7a98f9e372fedab734eff6bb50fc7def8bbd2ace4bf',
});
const review = (overrides = {}, bytes = record, archive = sample) =>
  reviewReaEvidence({ ...host, ...overrides }, bytes, archive);

function noGrants(result) {
  assert.equal(result.evidence, 'NOT VERIFIED');
  for (const key of ['execution', 'publication', 'write', 'paidInference', 'merge', 'deployment']) {
    assert.equal(result[`${key}Authorized`], false);
  }
}

function refused(result) {
  assert.ok(['DISABLED', 'REJECTED'].includes(result.status), result.status);
  assert.equal(typeof result.node, 'undefined');
  assert.equal(typeof result.observation, 'undefined');
  noGrants(result);
}

test('a complete synthetic record maps to a redacted GEAS node and inert observation', () => {
  const result = review();
  assert.equal(result.status, 'REVIEW_ONLY');
  noGrants(result);
  const { node, observation } = result;
  assert.equal(node.type, 'observation');
  assert.match(node.ref, /^rea:[0-9a-f]{64}$/);
  assert.equal(node.payload.evidenceId, 'ev_35e1e17fa221ddd05e29fd19506af97bfcf0535df9fb77200b30861c921655c1');
  assert.equal(node.payload.artifact.sha256, sha(sample));
  assert.equal(node.payload.recordSha256, sha(record));
  assert.equal(node.payload.analysis.modules, 1);
  assert.equal(node.payload.coverage, 'partial');
  assert.equal(observation.source, 'integration');
  assert.deepEqual(observation.evidenceRefs, [node.ref]);
  assert.equal(observation.observedAt, host.observedAt);
  assert.equal(observation.sourceEventId, node.ref);
  assert.doesNotMatch(JSON.stringify(result), /sample|Synthetic|\.asar|inventory-root/);
  assert.deepEqual(review(), result);
});

test('offline support for two exact pins cannot enable discovery on a newer release', () => {
  const prior = review({ packageVersion: REA.packageVersion, sourceSha: REA.sourceSha });
  assert.equal(prior.status, 'REVIEW_ONLY');
  assert.notEqual(prior.node.ref, review().node.ref);
  assert.equal(assessReaDiscovery(host, { tools: [{ name: REA.tool }] }).status, 'DISABLED');
  refused(review({ sourceSha: REA.sourceSha }));
  refused(review({ packageVersion: 'latest' }));
});

test('all host fields must be supplied as own data properties', () => {
  refused(reviewReaEvidence());
  for (const key of Object.keys(host)) {
    const missing = { ...host };
    delete missing[key];
    refused(reviewReaEvidence(missing, record, sample));
    refused(review({ [key]: false }));
    Object.defineProperty(missing, key, { get: () => assert.fail('getter') });
    refused(reviewReaEvidence(missing, record, sample));
  }
  refused(reviewReaEvidence(Object.create(host), record, sample));
  refused(reviewReaEvidence(new Proxy(host, { get() { assert.fail('proxy'); } }), record, sample));
  refused(review({ executionAuthorized: true }));
});

test('bind the approved bytes, byte length, canonical time, and raw report separately', () => {
  for (const observedAt of ['2026-02-29T02:04:06.000Z', '2999-12-31T00:00:00.000Z', 'yesterday']) {
    refused(review({ observedAt }));
  }
  refused(review({ artifactBytes: sample.length + 1 }));
  refused(review({ artifactSha256: '0'.repeat(64) }));
  refused(review({}, record, Buffer.alloc(sample.length)));
  refused(review({}, Buffer.concat([record, Buffer.from(' ')])));
  refused(reviewReaEvidence(host, record));
  refused(review({ artifactFormat: 'directory' }));
  refused(review({ recordSha256: '0'.repeat(64) }));
});

// Re-seal mutations so the tests reach checks beyond the raw and semantic hashes.
// The independent Python golden vector above remains the authority for the IDs.
function seal(prefix, value) {
  const encoded = JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);
  return `${prefix}_${sha(encoded)}`;
}
function refresh(object, key, prefix, extras = {}) {
  delete object[key];
  object[key] = seal(prefix, { ...object, ...extras });
}
function resealEvidence(data) {
  const body = { ...data, subject: data.subject.identity };
  delete body.evidence_format;
  delete body.evidence_id;
  delete body.caller_input_path;
  delete body.caller_input_paths;
  data.evidence_id = seal('ev', body);
}
function changed(mutate, overrides = {}, archive = sample) {
  const data = JSON.parse(record);
  const result = data.normalized_result;
  const { graph, semantic_graph: semantic } = result;
  const node = graph.nodes[0], root = node.observations[0];
  mutate({ data, result, graph, semantic, root });
  refresh(root, 'observation_id', 'jag_observation', { node_id: node.node_id });
  refresh(graph, 'graph_id', 'jag');
  semantic.application_graph_id = graph.graph_id;
  refresh(semantic, 'graph_id', 'jsrg');
  resealEvidence(data);
  const bytes = Buffer.from(JSON.stringify(data));
  return reviewReaEvidence({ ...host, ...overrides, recordSha256: sha(bytes) }, bytes, archive ?? undefined);
}

test('mixed case and Unicode keys preserve REA evidence IDs across host locales', () => {
  // The independent seal helper uses code unit order. Locale collation can put a before Z.
  const read = entries => changed(({ semantic }) => {
    semantic.nodes[0].properties = Object.fromEntries(entries);
  });
  const entries = [['a', 1], ['Z', 2], ['ä', 3], ['A', 4], ['😀', 5], ['\uE001', 6]];
  const first = read(entries), second = read(entries.toReversed());
  assert.equal(first.status, 'REVIEW_ONLY');
  assert.equal(second.status, 'REVIEW_ONLY');
  assert.equal(first.node.payload.evidenceId, second.node.payload.evidenceId);
  assert.notEqual(first.node.payload.recordSha256, second.node.payload.recordSha256);
});

test('rehashed contradictory artifact, graph and coverage claims are refused', () => {
  assert.equal(changed(({ data }) => assert.equal(data.evidence_format, 2)).status, 'REVIEW_ONLY');
  const mutations = [
    ({ data }) => { data.evidence_format++; },
    ({ data }) => { data.provider.version = '2'; },
    ({ data }) => { data.authority = 'analyst-inference'; },
    ({ data }) => { data.operation = 'other'; },
    ({ data }) => { data.raw_result = { text: 'private' }; },
    ({ data }) => { data.parameters.integrity_policy = 'record-and-continue'; },
    ({ data }) => { data.subject.identity.sha256 = 'a'.repeat(64); },
    ({ data }) => data.evidence_links.push(data.evidence_id),
    ({ result }) => result.integrity_contradictions.push({}),
    ({ result }) => { result.inventory_graph_sha256 = 'b'.repeat(64); },
    ({ result }) => { result.statistics.parsed_javascript_files = Number.MAX_SAFE_INTEGER; },
    ({ result }) => { result.statistics.modules = -1; },
    ({ root }) => { root.evidence.artifact.sha256 = '0'.repeat(64); },
    ({ root }) => { root.properties.bytes++; },
    ({ graph }) => graph.nodes.push(graph.nodes[0]),
    ({ graph }) => { graph.coverage.truncated = true; },
    ({ graph }) => { graph.root_node_ids[0] = 'missing'; },
    ({ semantic }) => { semantic.root_artifact_sha256 = 'c'.repeat(64); },
    ({ semantic }) => { semantic.nodes[0].application_node_ids = ['missing']; },
    ({ semantic }) => { semantic.evidence_contexts = []; },
    ({ semantic }) => { semantic.unknowns = [null]; },
    ({ semantic }) => { semantic.coverage.omitted_unknown_occurrences = -1; },
    ({ semantic }) => { semantic.coverage.families[0].retained_relations = 400; },
    ({ semantic }) => semantic.coverage.families[0].unknown_ids.push('absent'),
    ({ semantic }) => { semantic.coverage.status = 'complete'; },
    ({ semantic }) => semantic.coverage.families.pop(),
  ];
  for (const mutate of mutations) assert.equal(changed(mutate).status, 'REJECTED', String(mutate));
});

test('unknowns propagate, missing Electron coverage cannot become an observed zero', () => {
  const outcome = changed(({ semantic }) => { semantic.coverage.families[0].status = 'unsupported'; });
  assert.equal(outcome.node.payload.coverage, 'unknown');
  assert.equal(outcome.node.payload.analysis.ipcOperations, null);
  const partial = changed(({ result }) => { result.summary.electron_semantics = 'partial'; });
  assert.equal(partial.node.payload.analysis.ipcOperations, 0);
});

test('a directory uses the approved inventory digest only and never reads the path', () => {
  const directory = ({ data, result, root }) => {
    data.subject.identity.format = data.parameters.format = result.format = root.properties.format = 'directory';
    data.subject.local_path = result.input_path = data.parameters.input_path = '/inert/missing';
    root.properties.bytes = 0;
  };
  const options = { artifactFormat: 'directory', artifactBytes: 29 };
  refused(changed(directory, options));
  const ok = changed(directory, options, null);
  assert.equal(ok.node.payload.artifact.binding, 'host-inventory-only');
  assert.equal(ok.evidence, 'NOT VERIFIED');
});

test('caller spelling is hashed separately from the resolved subject and result', () => {
  const relative = changed(({ data }) => { data.parameters.input_path = './sample.asar'; });
  assert.equal(relative.status, 'REVIEW_ONLY');
  assert.notEqual(relative.node.payload.evidenceId, review().node.payload.evidenceId);
  assert.doesNotMatch(JSON.stringify(relative), /sample/);
  refused(changed(({ data }) => { data.subject.local_path = '/different.asar'; }));
  refused(changed(({ result }) => { result.input_path = '/different.asar'; }));
});

test('quoted separators, brackets and escapes do not count as JSON structure', () => {
  const punctuation = changed(({ data }) => {
    data.subject.name = String.raw`private\":\\${'[{,:'.repeat(45)}`;
  });
  assert.equal(punctuation.status, 'REVIEW_ONLY');
  assert.equal(punctuation.node.payload.evidenceId, review().node.payload.evidenceId);
  assert.doesNotMatch(JSON.stringify(punctuation), /private/);
});

test('record digest binds even excluded metadata, only safe fields leave the reader', () => {
  const raw = Buffer.from(record.toString().replace('"modules":1', '"modules":2'));
  refused(review({ recordSha256: sha(raw) }, raw));
  const renamed = changed(({ data }) => {
    data.subject.name = 'sensitive label';
    data.caller_input_path = 'sensitive caller path';
    data.caller_input_paths = { alias: ['sensitive spelling'] };
  });
  assert.equal(renamed.node.payload.evidenceId, review().node.payload.evidenceId);
  assert.notEqual(renamed.node.ref, review().node.ref);
  assert.doesNotMatch(JSON.stringify(renamed), /sensitive/);
});

test('malformed UTF-8, depth, duplicate or escaped keys, oversize and shared memory are refused', () => {
  for (const bytes of [
    Buffer.from([255]), Buffer.alloc(0), Buffer.alloc(2 * 1024 * 1024 + 1),
    Buffer.from(`${'['.repeat(41)}${']'.repeat(41)}`),
    Buffer.from(`{"evidence_format":2,${record.toString().slice(1)}`),
    Buffer.from(`{"evidence_\\u0066ormat":2,${record.toString().slice(1)}`),
    Buffer.from(record.toString().replace('"modules":1', '"modules":1e500')),
    Buffer.from(new SharedArrayBuffer(record.length)),
  ]) refused(review({ recordSha256: sha(bytes) }, bytes));
  const shared = Buffer.from(new SharedArrayBuffer(sample.length));
  shared.set(sample);
  refused(review({}, record, shared));
  refused(review({}, new Proxy(record, { get() { assert.fail('proxy'); } })));
  refused(review({}, record, Buffer.alloc(32 * 1024 * 1024 + 1)));
});

test('linked semantic relations must point to known nodes and a real evidence context', () => {
  function withRelation({ semantic }, changes = {}) {
    const node = semantic.nodes[0];
    const identity = { ...node.identity, role_key: 'binding' };
    const target = { ...node, kind: 'binding', identity, node_id: seal('jsrg_node', { kind: 'binding', identity }) };
    semantic.nodes.push(target);
    const relation = { source_node_id: node.node_id, target_node_id: target.node_id,
      evidence: node.evidence, properties: {}, resolution: 'resolved', relation: 'reads', ...changes };
    refresh(relation, 'relation_id', 'jsrg_relation');
    semantic.relations.push(relation);
    semantic.coverage.families.find(item => item.family === 'data-flow').retained_relations = 1;
  }
  assert.equal(changed(withRelation).node.payload.observed.semanticRelations, 1);
  refused(changed(args => withRelation(args, { target_node_id: 'missing' })));
  refused(changed(args => withRelation(args, { target_node_id: args.semantic.nodes[0].node_id })));
  refused(changed(args => withRelation(args, { resolution: 'candidate' })));
  refused(changed(args => withRelation(args, { resolution: 'estimated' })));
  refused(changed(args => {
    withRelation(args);
    for (const family of args.semantic.coverage.families) family.retained_relations = Number(family.family === 'timer');
  }));
  refused(changed(({ semantic }) => { semantic.nodes[0].evidence.context_id = 'unbound'; }));
});

test('numeric tokens must round-trip before hashing or projecting any counts', () => {
  for (const [field, replacement] of [
    ['"evidence_format":2', '"evidence_format":2.000000000000000001'],
    ['"parse_failures":0', '"parse_failures":-1e-1000'],
    ['"parse_failures":0', '"parse_failures":-0'],
  ]) {
    const bytes = Buffer.from(record.toString().replace(field, replacement));
    assert.notEqual(sha(bytes), host.recordSha256);
    refused(review({ recordSha256: sha(bytes) }, bytes));
  }
});

test('an archive digest covers only the supplied archive', () => {
  assert.ok(review().node.payload.limitations.includes('UNPACKED_COMPANIONS_NOT_VERIFIED'));
});

test('resealed evidence still requires traceable, referenced and internally consistent contexts', () => {
  for (const mutate of [
    context => { for (const key of Object.keys(context)) delete context[key]; },
    context => { context.artifact.artifact_id = `art_${'0'.repeat(64)}`; },
    context => { context.confidence = 'unknown'; },
    context => { context.state = 'inferred'; },
    context => { context.coverage.status = 'partial'; },
    context => { context.extractor.version = ''; },
  ]) {
    const outcome = changed(({ semantic }) => {
      const context = semantic.evidence_contexts[0];
      mutate(context);
      refresh(context, 'context_id', 'jsrg_evidence');
      semantic.nodes[0].evidence.context_id = context.context_id;
    });
    assert.equal(outcome.status, 'REJECTED', String(mutate));
  }
  refused(changed(({ semantic }) => {
    const extra = { ...semantic.evidence_contexts[0], confidence: 'high' };
    refresh(extra, 'context_id', 'jsrg_evidence');
    semantic.evidence_contexts.push(extra);
  }));
  refused(changed(({ semantic }) => {
    semantic.nodes[0].evidence.location = { available: false, reason: 'unknown', detail: 'Missing' };
  }));
  refused(changed(({ root }) => { root.evidence.location = {}; }));
});

test('root IDs, function owners, relation totals and family ordering must agree', () => {
  for (const mutate of [
    ({ graph }) => graph.root_node_ids.push(graph.root_node_ids[0]),
    ({ semantic }) => semantic.root_node_ids.push(semantic.root_node_ids[0]),
    ({ semantic }) => { semantic.nodes[0].function_node_id = semantic.nodes[0].node_id; },
    ({ semantic }) => semantic.coverage.families.reverse(),
    ({ semantic }) => {
      semantic.coverage.omitted_relations = 0;
      semantic.coverage.families[0].omitted_relations = 500;
    },
    ({ semantic }) => {
      semantic.coverage.omitted_relations = 1;
      for (const family of semantic.coverage.families) family.omitted_relations = 0;
    },
  ]) assert.equal(changed(mutate).status, 'REJECTED', String(mutate));
});

test('unknown facts must belong to one family and refer to unknown evidence', () => {
  function unknownContext(semantic, mode) {
    const origin = semantic.evidence_contexts[0];
    if (mode === 'observed') return origin;
    const context = { ...origin, authority: 'unknown', state: 'unknown', confidence: 'unknown',
      limitations: ['Synthetic unknown'] };
    refresh(context, 'context_id', 'jsrg_evidence');
    semantic.evidence_contexts.push(context);
    return context;
  }
  function addUnknown({ semantic }, mode) {
    const context = unknownContext(semantic, mode);
    const fact = { family: 'boundary', node_id: null, candidate_node_ids: [],
      reason: 'unknown-value', relation_kinds: ['parses'], detail: 'Synthetic unknown',
      evidence: { context_id: context.context_id,
        location: semantic.nodes[0].evidence.location } };
    if (mode === 'wrong') fact.relation_kinds = ['reads'];
    if (mode === 'empty') fact.relation_kinds = [];
    refresh(fact, 'unknown_id', 'jsrg_unknown');
    semantic.unknowns.push(fact);
    const ids = semantic.coverage.families[0].unknown_ids;
    if (mode !== 'missing') ids.push(fact.unknown_id);
    if (mode === 'duplicate') ids.push(fact.unknown_id);
  }
  assert.equal(changed(addUnknown).node.payload.observed.semanticUnknowns, 1);
  for (const mode of ['missing', 'wrong', 'empty', 'observed', 'duplicate']) {
    assert.equal(changed(args => addUnknown(args, mode)).status, 'REJECTED', mode);
  }
});

test('requested paths and IPC counts agree with the projected scope', () => {
  const select = ({ data, result }) => {
    data.parameters.source_paths = ['sample.js', 'sample.js'];
    result.source_selection = { requested_paths: [...data.parameters.source_paths], unselected_files: 0 };
  };
  const ok = changed(select);
  assert.equal(ok.node.payload.analysis.unselectedFiles, 0);
  assert.doesNotMatch(JSON.stringify(ok), /sample/);
  refused(changed(args => { select(args); delete args.data.parameters.source_paths; }));
  refused(changed(args => { select(args); delete args.result.source_selection; }));
  refused(changed(args => { select(args); args.result.source_selection.requested_paths.pop(); }));
  refused(changed(({ result }) => { result.summary.ipc.main_handlers = 400; }));
  refused(changed(({ result }) => {
    result.summary.ipc.operations = 2;
    result.summary.ipc.paired_renderer_transmissions = 1;
  }));
});

test('intact old IDs cannot back modified graphs, even after the outer record is resealed', () => {
  const data = JSON.parse(record);
  data.normalized_result.graph.nodes[0].observations[0].label = 'altered label';
  resealEvidence(data);
  const bytes = Buffer.from(JSON.stringify(data));
  refused(review({ recordSha256: sha(bytes) }, bytes));
});

test('the same capture replays, and a different capture time changes only the GLORIFIER reference', () => {
  const later = review({ observedAt: '2026-12-31T02:04:07.000Z' });
  assert.notEqual(later.node.ref, review().node.ref);
  assert.equal(later.node.payload.evidenceId, review().node.payload.evidenceId);
});

test('fingerprints require valid status and limitations as well as function identity', () => {
  function withFingerprint(semantic, kind = 'function') {
    const node = structuredClone(semantic.nodes[0]);
    node.kind = kind;
    node.identity.role_key = 'fingerprint-target';
    node.node_id = seal('jsrg_node', { kind: node.kind, identity: node.identity });
    semantic.nodes.push(node);
    semantic.nodes.sort((a, b) => a.node_id < b.node_id ? -1 : 1);
    const components = {
      parameter_arity: 0, normalized_ast_sha256: '1'.repeat(64),
      control_flow_sha256: '2'.repeat(64), relation_shape_sha256: '3'.repeat(64),
      literal_set_sha256: '4'.repeat(64), effects: [],
    };
    const fingerprint_sha256 = seal('hash', components).slice(5);
    const algorithm = 'rea.javascript-semantic-function';
    const identity = { function_node_id: node.node_id, algorithm, fingerprint_sha256 };
    semantic.fingerprints.push({
      ...identity, fingerprint_id: seal('jsrg_fingerprint', identity),
      components, status: 'complete', limitations: [], evidence: node.evidence,
    });
  }
  assert.equal(changed(({ semantic }) => withFingerprint(semantic)).status, 'REVIEW_ONLY');
  assert.equal(changed(({ semantic }) => {
    withFingerprint(semantic);
    semantic.fingerprints[0].status = 'partial';
    semantic.fingerprints[0].limitations = ['Synthetic incomplete fingerprint'];
  }).status, 'REVIEW_ONLY');
  refused(changed(({ semantic }) => withFingerprint(semantic, 'module')));
  refused(changed(({ semantic }) => {
    withFingerprint(semantic);
    semantic.fingerprints.push(structuredClone(semantic.fingerprints[0]));
  }));
  refused(changed(({ semantic }) => {
    withFingerprint(semantic);
    semantic.fingerprints[0].status = 'partial';
  }));
  refused(changed(({ semantic }) => {
    withFingerprint(semantic);
    semantic.fingerprints[0].status = 'unknown';
  }));
  refused(changed(({ semantic }) => {
    withFingerprint(semantic);
    delete semantic.fingerprints[0].limitations;
  }));
});

test('a non-complete semantic graph must identify its limitations', () => {
  refused(changed(({ semantic }) => { semantic.limitations = []; }));
});
