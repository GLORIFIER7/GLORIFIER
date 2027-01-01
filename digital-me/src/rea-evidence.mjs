// Digital Me host-side translation only. Callers supply an independently trusted
// manifest and inert bytes. No file lookup, REA invocation or mission submission.
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { readEvidenceNodeInput } from '../../src/lib/evidence-input.ts';
import { REA } from './rea-capability.mjs';

const pins = new Map([
  [REA.packageVersion, REA.sourceSha],
  ['7.1.0', 'ec47190da03da0f7022cb23c2f8bcf3c95c120a9'], // offline data only
]);
const boundary = Object.freeze({
  evidence: 'NOT VERIFIED', executionAuthorized: false, publicationAuthorized: false,
  writeAuthorized: false, paidInferenceAuthorized: false, mergeAuthorized: false, deploymentAuthorized: false,
});
const maxReport = 2 * 1024 * 1024;
const maxArtifact = 32 * 1024 * 1024;
const hash = value => createHash('sha256').update(value).digest('hex');
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
const count = n => Number.isSafeInteger(n) && n >= 0;
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonempty = s => typeof s === 'string' && s.length > 0 && !s.includes('\0');
const check = ok => { if (!ok) throw new Error('INVALID_REA_INPUT'); };
const checks = ['enabled', 'ownerAuthorized', 'isolationVerified', 'integrityVerified',
  'credentialsAbsent', 'networkDisabled', 'zeroCostVerified'];
const fields = [...checks, 'packageVersion', 'sourceSha', 'observedAt', 'artifactFormat',
  'artifactBytes', 'artifactSha256', 'recordSha256'];

function readHost(input) {
  check(!types.isProxy(input) && plain(input) && Object.getPrototypeOf(input) === Object.prototype);
  check(Reflect.ownKeys(input).length === fields.length);
  const host = Object.create(null);
  for (const key of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    check(descriptor && Object.hasOwn(descriptor, 'value'));
    host[key] = descriptor.value;
  }
  check(checks.every(key => host[key] === true));
  check(pins.has(host.packageVersion) && pins.get(host.packageVersion) === host.sourceSha);
  check(['asar', 'directory'].includes(host.artifactFormat));
  check(count(host.artifactBytes) && host.artifactBytes > 0 && host.artifactBytes <= maxArtifact);
  check(digest(host.recordSha256) && digest(host.artifactSha256));
  check(typeof host.observedAt === 'string' && host.observedAt.length === 24);
  const time = new Date(host.observedAt);
  check(time.getTime() <= Date.now() && time.toISOString() === host.observedAt);
  return host;
}

const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
const getBuffer = Object.getOwnPropertyDescriptor(typedArray, 'buffer').get;
const getLength = Object.getOwnPropertyDescriptor(typedArray, 'byteLength').get;
function snapshot(bytes, limit) {
  check(types.isUint8Array(bytes) && !types.isSharedArrayBuffer(getBuffer.call(bytes)));
  const size = getLength.call(bytes);
  check(size > 0 && size <= limit);
  return new Uint8Array(bytes);
}

// Bound nesting before JSON.parse. Count key separators outside strings and
// compare with parsed keys so duplicate names (including escapes) cannot vanish.
function parseReport(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  let quoted = false, depth = 0, members = 0, separators = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted && c === '\\') i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted) {
      if (c === '{' || c === '[') check(++depth <= 40);
      if (c === '}' || c === ']') depth--;
      if (c === ':') check(++members <= 60_000);
      if (c === ',') check(++separators < 100_000);
    }
  }
  let remaining = 100_000;
  const record = JSON.parse(text, (key, value, context) => {
    check(--remaining >= 0);
    // Check the spelling before accepting a rounded or underflowed Number.
    if (typeof value === 'number') {
      check(Math.abs(value) <= Number.MAX_SAFE_INTEGER && context.source === JSON.stringify(value));
    }
    if (typeof value === 'string') check(value.isWellFormed());
    check(key.isWellFormed() && key !== '__proto__');
    if (plain(value)) members -= Object.keys(value).length;
    return value;
  });
  check(members === 0);
  return record;
}

// Both pinned REA releases use UTF-16 code unit order. Locale collation changes evidence IDs.
function compareKeys(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

// Sort even integer-like keys lexically. Arrays retain order.
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (!plain(value)) return JSON.stringify(value);
  return '{' + Object.keys(value).sort(compareKeys).map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}
const tag = (prefix, value) => prefix + '_' + hash(canonical(value));
const matches = (a, b) => canonical(a) === canonical(b);

function exact(input, required, optional = []) {
  check(plain(input) && required.every(k => Object.hasOwn(input, k)));
  check(Object.keys(input).every(k => required.includes(k) || optional.includes(k)));
}

const semantics = ['subject', 'provider', 'analysis_profile', 'predicate_type', 'operation', 'parameters',
  'raw_result', 'normalized_result', 'confidence', 'authority', 'environment', 'limitations',
  'relationship_coverage', 'locations', 'evidence_links'];

function checkRecord(record, host) {
  exact(record, ['evidence_id', 'evidence_format', ...semantics], ['caller_input_path', 'caller_input_paths']);
  check(record.evidence_format === 2 && record.operation === REA.tool &&
    record.predicate_type === 'rea.javascript-application-analysis');
  check(matches(record.provider, {
    id: 'rea-javascript-application', name: 'REA JavaScript application analyzer', version: '1',
  }));
  check(record.confidence === 'derived' && record.authority === 'shipped-artifact');
  for (const key of ['raw_result', 'environment', 'analysis_profile', 'relationship_coverage']) {
    check(record[key] === null);
  }
  check(matches(record.evidence_links, []) &&
    matches(record.locations, [{ kind: 'artifact-path', path: 'artifact-root' }]));
  exact(record.subject, ['identity', 'name', 'local_path']);
  const { identity, name, local_path: path } = record.subject;
  check(nonempty(name) && nonempty(path));
  check(!Object.hasOwn(record, 'caller_input_path') || nonempty(record.caller_input_path));
  if (Object.hasOwn(record, 'caller_input_paths')) {
    check(plain(record.caller_input_paths));
    for (const [key, paths] of Object.entries(record.caller_input_paths)) {
      check(nonempty(key) && (nonempty(paths) || (Array.isArray(paths) && paths.every(nonempty))));
    }
  }
  check(matches(identity, { kind: 'file', format: host.artifactFormat, sha256: host.artifactSha256,
    architecture: null, selection: null }));
  const semantic = Object.fromEntries(semantics.map(k => [k, record[k]]));
  semantic.subject = identity;
  check(record.evidence_id === tag('ev', semantic));

  const result = record.normalized_result;
  exact(result, ['input_path', 'format', 'root_artifact_sha256', 'inventory_manifest_id',
    'inventory_graph_sha256', 'integrity_contradictions', 'graph', 'summary', 'statistics',
    'limitations', 'semantic_graph'], ['source_selection', 'route_inventory']);
  const parameters = record.parameters;
  exact(parameters, ['input_path', 'format', 'integrity_policy'], ['semantic_precision',
    'semantic_analysis', 'max_semantic_nodes', 'max_semantic_nodes_per_file', 'max_semantic_unknowns',
    'max_semantic_unknowns_per_file', 'source_paths', 'max_heap_mb', 'analysis_timeout_ms']);
  check(parameters.integrity_policy === 'fail' && ['auto', host.artifactFormat].includes(parameters.format));
  check(nonempty(parameters.input_path) && result.input_path === path && result.format === host.artifactFormat);
  check(Object.hasOwn(parameters, 'source_paths') === Object.hasOwn(result, 'source_selection'));
  if (result.source_selection !== undefined) {
    check(matches(parameters.source_paths, result.source_selection.requested_paths));
  }
  check(result.root_artifact_sha256 === host.artifactSha256 && digest(result.inventory_graph_sha256));
  check(typeof result.inventory_manifest_id === 'string' && /^agm_[a-f0-9]{64}$/u.test(result.inventory_manifest_id));
  check(matches(result.integrity_contradictions, []) && matches(record.limitations, result.limitations));
  check(Array.isArray(result.limitations) && result.limitations.every(nonempty));
  return result;
}

function graphNodes(graph, prefix, schema) {
  const { graph_id: id, ...content } = graph;
  check(graph.schema === schema && id === tag(prefix, content));
  check(Array.isArray(graph.nodes) && graph.nodes.length > 0);
  const ids = new Set();
  for (const { node_id, kind, identity } of graph.nodes) {
    check(nonempty(kind) && plain(identity) && !ids.has(node_id));
    check(node_id === tag(prefix + '_node', { kind, identity }));
    ids.add(node_id);
  }
  check(Array.isArray(graph.root_node_ids) && graph.root_node_ids.length > 0 &&
    new Set(graph.root_node_ids).size === graph.root_node_ids.length && graph.root_node_ids.every(key => ids.has(key)));
  const { status, truncated, limits } = graph.coverage;
  check(['complete', 'partial', 'unknown', 'unavailable'].includes(status));
  check(typeof truncated === 'boolean' && Array.isArray(limits));
  if (truncated) check(status === 'partial' && limits.length > 0);
  check(Array.isArray(graph.limitations) && graph.limitations.every(nonempty));
  return ids;
}

function edges(items, key, prefix, ids) {
  const seen = new Set();
  check(Array.isArray(items));
  for (const { [key]: id, ...edge } of items) {
    check(ids.has(edge.source_node_id) && ids.has(edge.target_node_id));
    check(!seen.has(id) && id === tag(prefix, edge));
    seen.add(id);
  }
}

// Static relation vocabulary shared by the two reviewed REA revisions.
const relationTypes = {
  boundary: ['coerces', 'parses', 'validates'],
  'call-flow': ['argument-to-parameter', 'calls', 'returns-to-call'],
  'child-process': ['connects-stdio', 'forwards-signal', 'listens-error', 'listens-exit', 'spawns', 'supplies-argv', 'supplies-env'],
  closure: ['captures'],
  configuration: ['defaults', 'overrides', 'reads-argv', 'reads-config', 'reads-environment'],
  'data-flow': ['aliases', 'defines', 'influences', 'reads', 'writes'],
  event: ['dispatches-candidate', 'registers-listener', 'removes-listener'],
  'object-flow': ['destructures', 'reads-property', 'spreads', 'writes-property'],
  'promise-ownership': ['aggregates', 'awaits', 'chains', 'creates-promise', 'detaches-task', 'owns', 'returns-task'],
  request: ['consumed-by', 'constructs-request', 'supplies-request-field'],
  'resource-lifecycle': ['acquires', 'releases'],
  timer: ['cancels-timer', 'schedules-timer'],
};
const families = Object.keys(relationTypes);
const familyOf = new Map(families.flatMap(name => relationTypes[name].map(type => [type, name])));

function checkCoverage(coverage, limitations) {
  const { status, truncated, omitted_count: omitted, limits } = coverage;
  check(['complete', 'partial', 'unknown', 'unavailable'].includes(status));
  check(typeof truncated === 'boolean' && Array.isArray(limits) && (omitted === null || count(omitted)));
  if (truncated) check(status === 'partial' && limits.length > 0 && omitted !== 0);
  if (status === 'complete') check(omitted === 0);
  else check(limitations.length > 0);
  if (status === 'unknown' || status === 'unavailable') check(omitted === null);
}

function unavailable(value) {
  exact(value, ['available', 'reason', 'detail']);
  check(value.available === false && nonempty(value.reason) && nonempty(value.detail));
}

function checkLocation(location, state) {
  if (location.available === true) {
    exact(location, ['available', 'value']);
    check(nonempty(location.value.kind));
    if (location.value.kind === 'artifact-path') check(nonempty(location.value.path));
  } else {
    check(state !== 'observed');
    unavailable(location);
  }
}

function checkContext(context) {
  exact(context, ['artifact', 'authority', 'state', 'confidence', 'extractor', 'coverage', 'limitations', 'evidence_ids']);
  const { artifact, authority, state, confidence, extractor, limitations, evidence_ids } = context;
  check(Array.isArray(limitations) && limitations.every(nonempty));
  checkCoverage(context.coverage, limitations);
  check(Array.isArray(evidence_ids) && evidence_ids.every(id => nonempty(id) && /^ev_[a-f0-9]{64}$/u.test(id)));
  exact(extractor, ['name', 'version', 'operation', 'executable_sha256']);
  check([extractor.name, extractor.version, extractor.operation].every(nonempty));
  check(extractor.executable_sha256 === null || digest(extractor.executable_sha256));
  if (artifact.available === true) {
    exact(artifact, ['available', 'artifact_id', 'sha256']);
    check(digest(artifact.sha256) && artifact.artifact_id === 'art_' + artifact.sha256);
  } else unavailable(artifact);
  const backed = ['artifact-bytes', 'ast-static-analysis', 'controlled-replay', 'native-analysis-provider',
    'managed-static-analysis'];
  const inferred = ['static-relationship-inference', 'cross-layer-reconciliation', 'cross-version-comparison'];
  const uncertain = state === 'unknown' || state === 'unavailable';
  if (backed.includes(authority)) check(state === 'unavailable' || artifact.available);
  else if (inferred.includes(authority)) check(state === 'inferred');
  else if (authority === 'unknown') check(uncertain);
  else check(['historical-reference', 'passive-cdp-runtime', 'user-assertion'].includes(authority));
  if (state !== 'observed') check(limitations.length > 0);
  if (uncertain) check(confidence === 'unknown');
  else if (state === 'inferred') check(['high', 'medium', 'low'].includes(confidence));
  else check(state === 'observed' && ['exact', 'high', 'medium', 'low'].includes(confidence));
}

function checkInventory(result, host) {
  const { graph, root_artifact_sha256: root, inventory_graph_sha256: graphSha } = result;
  const inventoryId = tag('art', { sha256: root });
  const manifest = tag('agm', { graph_sha256: graphSha, root_artifact_id: inventoryId });
  check(result.inventory_manifest_id === manifest && matches(result.limitations, graph.limitations));
  let found = false;
  const ids = new Set();
  for (const node of graph.nodes) {
    check(Array.isArray(node.observations) && node.observations.length > 0);
    for (const { observation_id: id, ...obs } of node.observations) {
      check(!ids.has(id) && id === tag('jag_observation', { ...obs, node_id: node.node_id }));
      ids.add(id);
      const { evidence: e, properties: p } = obs;
      const { location, ...context } = e;
      checkContext(context);
      checkLocation(location, e.state);
      if (e.extractor.operation !== 'inventory-root') continue;
      // Package entry points may be the graph roots. Locate the inventory by observation.
      check(!found && node.kind === 'artifact' && node.identity.strategy === 'content-digest');
      check(node.identity.sha256 === root && e.artifact.available === true &&
        e.artifact.sha256 === root && e.artifact.artifact_id === 'art_' + root);
      check(e.state === 'observed' && e.authority === 'artifact-bytes' && e.confidence === 'exact');
      check(p.format === host.artifactFormat && p.bytes === (p.format === 'asar' ? host.artifactBytes : 0));
      check(p.inventory_artifact_id === inventoryId && p.inventory_manifest_id === manifest &&
        p.inventory_graph_sha256 === graphSha);
      found = true;
    }
  }
  check(found);
}

function checkReferences(graph, nodes) {
  const contexts = new Map(), used = new Set(), unknowns = new Map();
  check(Array.isArray(graph.evidence_contexts) && Array.isArray(graph.unknowns) &&
    Array.isArray(graph.fingerprints));
  for (const { context_id: id, ...context } of graph.evidence_contexts) {
    check(!contexts.has(id) && id === tag('jsrg_evidence', context));
    checkContext(context);
    contexts.set(id, context.state);
  }
  for (const list of [graph.nodes, graph.relations, graph.unknowns, graph.fingerprints]) {
    for (const { evidence } of list) {
      exact(evidence, ['context_id', 'location']);
      check(contexts.has(evidence.context_id));
      checkLocation(evidence.location, contexts.get(evidence.context_id));
      used.add(evidence.context_id);
    }
  }
  check(used.size === contexts.size);
  const functions = new Set(graph.nodes.filter(n => n.kind === 'function').map(n => n.node_id));
  for (const node of graph.nodes) check(node.function_node_id === null || functions.has(node.function_node_id));
  for (const relation of graph.relations) {
    check(relation.source_node_id !== relation.target_node_id);
    check(['resolved', 'candidate'].includes(relation.resolution));
    if (relation.resolution === 'candidate') check(contexts.get(relation.evidence.context_id) !== 'observed');
  }
  for (const { unknown_id: id, ...fact } of graph.unknowns) {
    check(!unknowns.has(id) && id === tag('jsrg_unknown', fact) && families.includes(fact.family));
    check(fact.node_id === null || nodes.has(fact.node_id));
    check(Array.isArray(fact.candidate_node_ids) && fact.candidate_node_ids.every(n => nodes.has(n)));
    check(['unknown', 'unavailable'].includes(contexts.get(fact.evidence.context_id)));
    check(nonempty(fact.reason) && nonempty(fact.detail) && Array.isArray(fact.relation_kinds) &&
      fact.relation_kinds.length > 0 && fact.relation_kinds.every(kind => familyOf.get(kind) === fact.family));
    unknowns.set(id, fact.family);
  }
  const fingerprintIds = new Set();
  for (const f of graph.fingerprints) {
    const { function_node_id, algorithm, fingerprint_sha256 } = f;
    check(functions.has(function_node_id) && algorithm === 'rea.javascript-semantic-function');
    check(!fingerprintIds.has(f.fingerprint_id));
    fingerprintIds.add(f.fingerprint_id);
    check(plain(f.components) && hash(canonical(f.components)) === fingerprint_sha256);
    check(f.fingerprint_id === tag('jsrg_fingerprint', { function_node_id, algorithm, fingerprint_sha256 }));
    // Both pinned producer schemas require an explicit coverage state and
    // limitations for an incomplete fingerprint, even when its digest matches.
    check(['complete', 'partial', 'unavailable'].includes(f.status) &&
      Array.isArray(f.limitations) && f.limitations.every(nonempty));
    if (f.status !== 'complete') check(f.limitations.length > 0);
  }
  return unknowns;
}

function checkFamilies(graph, unknowns) {
  const coverage = graph.coverage;
  check(Array.isArray(coverage.families) && coverage.families.length === families.length);
  const omitted = coverage.omitted_unknown_occurrences;
  const incomplete = new Set(unknowns.values());
  if (omitted !== undefined) {
    check(Array.isArray(omitted) && omitted.length > 0 && coverage.truncated);
    for (const entry of omitted) {
      check(families.includes(entry.family) && nonempty(entry.reason) && count(entry.occurrences) && entry.occurrences > 0);
      incomplete.add(entry.family);
    }
  }
  if (coverage.truncated) check(coverage.omitted_nodes !== 0 || coverage.omitted_relations !== 0 || omitted);
  const pending = new Map(unknowns);
  let omittedTotal = 0, allKnown = true;
  const retained = new Map(families.map(name => [name, 0]));
  for (const { relation } of graph.relations) {
    const family = familyOf.get(relation);
    check(family !== undefined);
    retained.set(family, retained.get(family) + 1);
  }
  for (const [index, family] of coverage.families.entries()) {
    check(family.family === families[index] && ['complete', 'partial', 'unknown', 'unsupported'].includes(family.status));
    check(count(family.retained_relations) && (family.omitted_relations === null || count(family.omitted_relations)));
    if (family.omitted_relations === null) allKnown = false;
    else omittedTotal += family.omitted_relations;
    check(Array.isArray(family.unknown_ids));
    for (const id of family.unknown_ids) check(pending.get(id) === family.family && pending.delete(id));
    if (family.status === 'complete') check(family.omitted_relations === 0 && !incomplete.has(family.family));
    check(family.retained_relations === retained.get(family.family));
  }
  check(pending.size === 0 && count(omittedTotal));
  if (coverage.omitted_relations !== null) {
    check(allKnown ? omittedTotal === coverage.omitted_relations : omittedTotal <= coverage.omitted_relations);
  }
}

function checkGraphs(result, host) {
  const { graph, semantic_graph: semantic, root_artifact_sha256: root } = result;
  const app = graphNodes(graph, 'jag', 'JavaScriptApplicationGraph');
  check(semantic.application_graph_id === graph.graph_id && semantic.root_artifact_sha256 === root);
  const nodes = graphNodes(semantic, 'jsrg', 'JavaScriptSemanticRelationGraph');
  edges(graph.edges, 'edge_id', 'jag_edge', app);
  edges(semantic.relations, 'relation_id', 'jsrg_relation', nodes);
  checkInventory(result, host);
  for (const node of semantic.nodes) {
    check(Array.isArray(node.application_node_ids) && node.application_node_ids.every(id => app.has(id)));
  }
  const a = graph.coverage, b = semantic.coverage;
  checkCoverage(a, graph.limitations);
  if (b.status !== 'complete') check(semantic.limitations.length > 0);
  check([b.omitted_nodes, b.omitted_relations].every(n => n === null || count(n)));
  checkFamilies(semantic, checkReferences(semantic, nodes));
  if (b.status === 'complete') {
    check(b.omitted_nodes === 0 && b.omitted_relations === 0 && !b.omitted_unknown_occurrences);
    check(b.families.every(f => f.status === 'complete'));
  }
  // Even complete static graphs cannot establish runtime behavior or full coverage.
  const statuses = [a.status, b.status, ...b.families.map(f => f.status)];
  return statuses.some(s => !['complete', 'partial'].includes(s)) ? 'unknown' : 'partial';
}

const statKeys = ['relevant_files', 'nested_asar_containers', 'text_bytes_read', 'invalid_utf8_files',
  'parsed_javascript_files', 'skipped_javascript_files', 'visited_ast_nodes', 'findings', 'modules', 'parse_failures'];
const summaryKeys = ['browser_windows', 'explicit_web_preferences', 'preload_entrypoints',
  'context_bridge_apis', 'exposed_api_members', 'sender_validation_observations', 'utility_processes',
  'resolved_utility_entrypoints', 'native_addon_bindings', 'resolved_native_addon_bindings', 'protocol_registrations'];
const ipcKeys = ['operations', 'literal_channels', 'dynamic_channel_operations', 'renderer_transmissions',
  'renderer_listeners', 'main_handlers', 'paired_renderer_transmissions',
  'ambiguous_renderer_transmissions', 'unpaired_literal_renderer_transmissions'];

function project(result, host) {
  const { graph, semantic_graph: semantic, statistics: s, summary } = result;
  const coverage = checkGraphs(result, host);
  exact(s, statKeys);
  exact(summary, [...summaryKeys, 'ipc'], ['v8_cached_data_compilations', 'electron_semantics', 'unproven']);
  exact(summary.ipc, ipcKeys);
  check(statKeys.every(key => count(s[key])) && summaryKeys.every(key => count(summary[key])) &&
    ipcKeys.every(key => count(summary.ipc[key])));
  const ipc = summary.ipc;
  check([ipc.literal_channels, ipc.dynamic_channel_operations, ipc.renderer_transmissions,
    ipc.renderer_listeners, ipc.main_handlers].every(n => n <= ipc.operations));
  check([ipc.paired_renderer_transmissions, ipc.ambiguous_renderer_transmissions,
    ipc.unpaired_literal_renderer_transmissions].every(n => n <= ipc.renderer_transmissions));
  check(s.parsed_javascript_files <= s.relevant_files && s.skipped_javascript_files <= s.relevant_files &&
    s.invalid_utf8_files <= s.relevant_files);
  const electron = summary.electron_semantics;
  check(electron === undefined || ['recovered', 'partial', 'empty'].includes(electron));
  const unselected = result.source_selection;
  if (unselected !== undefined) {
    check(count(unselected.unselected_files) && unselected.unselected_files <= s.relevant_files && Array.isArray(unselected.requested_paths) &&
      unselected.requested_paths.length > 0 && unselected.requested_paths.every(nonempty));
  }

  return {
    coverage,
    observed: { applicationNodes: graph.nodes.length, applicationEdges: graph.edges.length,
      semanticNodes: semantic.nodes.length, semanticRelations: semantic.relations.length,
      semanticUnknowns: semantic.unknowns.length, limitationCount: result.limitations.length },
    analysis: { modules: s.modules, parsedFiles: s.parsed_javascript_files, skippedFiles: s.skipped_javascript_files,
      parseFailures: s.parse_failures, invalidUtf8Files: s.invalid_utf8_files,
      unselectedFiles: unselected?.unselected_files ?? null,
      electronCoverage: electron ?? 'unknown',
      ipcOperations: electron === 'recovered' || electron === 'partial' ? summary.ipc.operations : null },
    limitations: ['STATIC_PROJECTION_ONLY', 'PRODUCER_NOT_AUTHENTICATED', 'NO_RUNTIME_EVIDENCE',
      'SOURCE_TEXT_AND_PATHS_OMITTED', 'FULL_PROVIDER_SCHEMA_NOT_VALIDATED',
      ...(host.artifactFormat === 'asar' ? ['UNPACKED_COMPANIONS_NOT_VERIFIED'] : [])],
    recommendation: 'INDEPENDENTLY_COMPARE_WITH_OWNED_BUILD',
  };
}

function review(host, bytes, artifact) {
  const raw = snapshot(bytes, maxReport);
  check(hash(raw) === host.recordSha256);
  const file = host.artifactFormat === 'asar';
  if (file) {
    const archive = snapshot(artifact, maxArtifact);
    check(archive.length === host.artifactBytes && hash(archive) === host.artifactSha256);
  } else check(artifact === undefined); // directory roots come from an independent inventory
  const record = parseReport(raw);
  const result = checkRecord(record, host);
  const payload = {
    schemaVersion: 1, producer: REA.packageName, producerVersion: host.packageVersion,
    sourceSha: host.sourceSha, toolName: REA.tool, providerVersion: record.provider.version,
    analysisProfile: 'static-javascript-v2', observedAt: host.observedAt,
    evidenceId: record.evidence_id, recordSha256: host.recordSha256, recordBytes: raw.length,
    artifact: { format: host.artifactFormat, sha256: host.artifactSha256, bytes: host.artifactBytes,
      binding: file ? 'archive-bytes' : 'host-inventory-only' },
    ...project(result, host), ...boundary,
  };
  const ref = 'rea:' + hash(canonical(payload));
  const node = readEvidenceNodeInput({ type: 'observation', ref, payload });
  const observation = { source: 'integration', sourceEventId: ref, severity: 'low',
    observedAt: host.observedAt, evidenceRefs: [ref],
    summary: 'Review a static JavaScript analysis against the approved build. Runtime behavior remains unverified.' };
  return { status: 'REVIEW_ONLY', node, observation, ...boundary };
}

export function reviewReaEvidence(host, reportBytes, archiveBytes) {
  let input;
  try { input = readHost(host); }
  catch { return { status: 'DISABLED', ...boundary }; }
  try { return review(input, reportBytes, archiveBytes); }
  catch { return { status: 'REJECTED', ...boundary }; }
}
