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

function copyHostFields(input) {
  check(!types.isProxy(input) && plain(input) && Object.getPrototypeOf(input) === Object.prototype);
  check(Reflect.ownKeys(input).length === fields.length);
  const host = Object.create(null);
  for (const key of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    check(descriptor && Object.hasOwn(descriptor, 'value'));
    host[key] = descriptor.value;
  }
  return host;
}

function checkCaptureTime(observedAt) {
  check(typeof observedAt === 'string' && observedAt.length === 24);
  const time = new Date(observedAt);
  check(time.getTime() <= Date.now() && time.toISOString() === observedAt);
}

function readHost(input) {
  const host = copyHostFields(input);
  check(checks.every(key => host[key] === true));
  check(pins.has(host.packageVersion) && pins.get(host.packageVersion) === host.sourceSha);
  check(['asar', 'directory'].includes(host.artifactFormat));
  check(count(host.artifactBytes) && host.artifactBytes > 0 && host.artifactBytes <= maxArtifact);
  check(digest(host.recordSha256) && digest(host.artifactSha256));
  checkCaptureTime(host.observedAt);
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

function countToken(token, totals) {
  if ('{['.includes(token)) check(++totals.depth <= 40);
  else if ('}]'.includes(token)) totals.depth--;
  else if (token === ':') check(++totals.members <= 60_000);
  else if (token === ',') check(++totals.separators < 100_000);
}

// Bound nesting before JSON.parse. Only count punctuation outside strings.
function countMembers(text) {
  const totals = { depth: 0, members: 0, separators: 0 };
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const token = text[index];
    if (token === '"') quoted = !quoted;
    else if (!quoted) countToken(token, totals);
    else if (token === '\\') index++;
  }
  return totals.members;
}

function checkToken(key, value, context) {
  check(key.isWellFormed() && key !== '__proto__');
  if (typeof value === 'string') check(value.isWellFormed());
  // Check the spelling before accepting a rounded or underflowed Number.
  if (typeof value === 'number') {
    check(Math.abs(value) <= Number.MAX_SAFE_INTEGER);
    check(context.source === JSON.stringify(value));
  }
}

function parseReport(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  let members = countMembers(text);
  let remaining = 100_000;
  const record = JSON.parse(text, (key, value, context) => {
    check(--remaining >= 0);
    checkToken(key, value, context);
    // A duplicate key, including an escaped alias, would leave an extra colon.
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
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (!plain(value)) return JSON.stringify(value);
  const entries = Object.keys(value).sort(compareKeys).map(key => `${JSON.stringify(key)}:${canonical(value[key])}`);
  return `{${entries.join(',')}}`;
}
const tag = (prefix, value) => `${prefix}_${hash(canonical(value))}`;
const matches = (a, b) => canonical(a) === canonical(b);

function exact(input, required, optional = []) {
  check(plain(input) && required.every(k => Object.hasOwn(input, k)));
  check(Object.keys(input).every(k => required.includes(k) || optional.includes(k)));
}

const semantics = ['subject', 'provider', 'analysis_profile', 'predicate_type', 'operation', 'parameters',
  'raw_result', 'normalized_result', 'confidence', 'authority', 'environment', 'limitations',
  'relationship_coverage', 'locations', 'evidence_links'];

function checkEnvelope(record) {
  exact(record, ['evidence_id', 'evidence_format', ...semantics], ['caller_input_path', 'caller_input_paths']);
  check(record.evidence_format === 2);
  check(record.operation === REA.tool && record.predicate_type === 'rea.javascript-application-analysis');
  check(matches(record.provider, {
    id: 'rea-javascript-application', name: 'REA JavaScript application analyzer', version: '1',
  }));
  check(record.confidence === 'derived' && record.authority === 'shipped-artifact');
  for (const key of ['raw_result', 'environment', 'analysis_profile', 'relationship_coverage']) {
    check(record[key] === null);
  }
  check(matches(record.evidence_links, []));
  check(matches(record.locations, [{ kind: 'artifact-path', path: 'artifact-root' }]));
}

function checkCallerPaths(record) {
  if (Object.hasOwn(record, 'caller_input_path')) check(nonempty(record.caller_input_path));
  if (!Object.hasOwn(record, 'caller_input_paths')) return;
  check(plain(record.caller_input_paths));
  for (const [key, paths] of Object.entries(record.caller_input_paths)) {
    check(nonempty(key));
    check(Array.isArray(paths) ? paths.every(nonempty) : nonempty(paths));
  }
}

function checkIdentity(record, host) {
  exact(record.subject, ['identity', 'name', 'local_path']);
  const { identity, name, local_path: path } = record.subject;
  check(nonempty(name) && nonempty(path));
  check(matches(identity, { kind: 'file', format: host.artifactFormat, sha256: host.artifactSha256,
    architecture: null, selection: null }));
  const semantic = Object.fromEntries(semantics.map(k => [k, record[k]]));
  semantic.subject = identity;
  check(record.evidence_id === tag('ev', semantic));
}

function checkInvocation(record, result, host) {
  const parameters = record.parameters;
  exact(parameters, ['input_path', 'format', 'integrity_policy'], ['semantic_precision',
    'semantic_analysis', 'max_semantic_nodes', 'max_semantic_nodes_per_file', 'max_semantic_unknowns',
    'max_semantic_unknowns_per_file', 'source_paths', 'max_heap_mb', 'analysis_timeout_ms']);
  check(parameters.integrity_policy === 'fail' && ['auto', host.artifactFormat].includes(parameters.format));
  // REA records the caller's original spelling but resolves the subject and result paths.
  check(nonempty(parameters.input_path));
  check(result.input_path === record.subject.local_path && result.format === host.artifactFormat);
  check(Object.hasOwn(parameters, 'source_paths') === Object.hasOwn(result, 'source_selection'));
  if (result.source_selection !== undefined) {
    check(matches(parameters.source_paths, result.source_selection.requested_paths));
  }
}

function checkRecord(record, host) {
  checkEnvelope(record);
  checkCallerPaths(record);
  checkIdentity(record, host);
  const result = record.normalized_result;
  exact(result, ['input_path', 'format', 'root_artifact_sha256', 'inventory_manifest_id',
    'inventory_graph_sha256', 'integrity_contradictions', 'graph', 'summary', 'statistics',
    'limitations', 'semantic_graph'], ['source_selection', 'route_inventory']);
  checkInvocation(record, result, host);
  check(result.root_artifact_sha256 === host.artifactSha256 && digest(result.inventory_graph_sha256));
  check(typeof result.inventory_manifest_id === 'string' && /^agm_[a-f0-9]{64}$/u.test(result.inventory_manifest_id));
  check(matches(result.integrity_contradictions, []) && matches(record.limitations, result.limitations));
  check(Array.isArray(result.limitations) && result.limitations.every(nonempty));
  return result;
}

function collectNodeIds(nodes, prefix) {
  check(Array.isArray(nodes) && nodes.length > 0);
  const ids = new Set();
  for (const { node_id, kind, identity } of nodes) {
    check(nonempty(kind) && plain(identity) && !ids.has(node_id));
    check(node_id === tag(`${prefix}_node`, { kind, identity }));
    ids.add(node_id);
  }
  return ids;
}

function checkGraphMetadata(graph) {
  const { status, truncated, limits } = graph.coverage;
  check(['complete', 'partial', 'unknown', 'unavailable'].includes(status));
  check(typeof truncated === 'boolean' && Array.isArray(limits));
  if (truncated) check(status === 'partial' && limits.length > 0);
  check(Array.isArray(graph.limitations) && graph.limitations.every(nonempty));
}

function graphNodes(graph, prefix, schema) {
  const { graph_id: id, ...content } = graph;
  check(graph.schema === schema && id === tag(prefix, content));
  const ids = collectNodeIds(graph.nodes, prefix);
  const roots = graph.root_node_ids;
  check(Array.isArray(roots) && roots.length > 0);
  check(new Set(roots).size === roots.length && roots.every(key => ids.has(key)));
  checkGraphMetadata(graph);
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
  check(typeof truncated === 'boolean');
  check(Array.isArray(limits));
  check(nullableCount(omitted));
  if (truncated) {
    check(status === 'partial');
    check(limits.length > 0);
    check(omitted !== 0);
  }
  if (status === 'complete') check(omitted === 0);
  else check(limitations.length > 0);
  if (['unknown', 'unavailable'].includes(status)) check(omitted === null);
}

function nullableCount(value) {
  return value === null || count(value);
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

function checkArtifact(artifact) {
  if (artifact.available === true) {
    exact(artifact, ['available', 'artifact_id', 'sha256']);
    check(digest(artifact.sha256));
    check(artifact.artifact_id === `art_${artifact.sha256}`);
  } else unavailable(artifact);
}

const artifactAuthorities = ['artifact-bytes', 'ast-static-analysis', 'controlled-replay',
  'native-analysis-provider', 'managed-static-analysis'];
const inferredAuthorities = ['static-relationship-inference', 'cross-layer-reconciliation', 'cross-version-comparison'];
const uncertainStates = ['unknown', 'unavailable'];

function checkAuthority({ authority, state, artifact }) {
  if (artifactAuthorities.includes(authority)) check(state === 'unavailable' || artifact.available);
  else if (inferredAuthorities.includes(authority)) check(state === 'inferred');
  else if (authority === 'unknown') check(uncertainStates.includes(state));
  else check(['historical-reference', 'passive-cdp-runtime', 'user-assertion'].includes(authority));
}

function checkConfidence({ state, confidence, limitations }) {
  if (state !== 'observed') check(limitations.length > 0);
  if (uncertainStates.includes(state)) check(confidence === 'unknown');
  else if (state === 'inferred') check(['high', 'medium', 'low'].includes(confidence));
  else {
    check(state === 'observed');
    check(['exact', 'high', 'medium', 'low'].includes(confidence));
  }
}

function checkContext(context) {
  exact(context, ['artifact', 'authority', 'state', 'confidence', 'extractor', 'coverage', 'limitations', 'evidence_ids']);
  const { artifact, extractor, limitations, evidence_ids } = context;
  check(Array.isArray(limitations));
  check(limitations.every(nonempty));
  checkCoverage(context.coverage, limitations);
  check(Array.isArray(evidence_ids));
  check(evidence_ids.every(id => nonempty(id) && /^ev_[a-f0-9]{64}$/u.test(id)));
  exact(extractor, ['name', 'version', 'operation', 'executable_sha256']);
  check([extractor.name, extractor.version, extractor.operation].every(nonempty));
  check(extractor.executable_sha256 === null || digest(extractor.executable_sha256));
  checkArtifact(artifact);
  checkAuthority(context);
  checkConfidence(context);
}

function checkObservation(observation, nodeId, ids) {
  const { observation_id: id, ...content } = observation;
  check(!ids.has(id));
  check(id === tag('jag_observation', { ...content, node_id: nodeId }));
  ids.add(id);
  const { location, ...context } = content.evidence;
  checkContext(context);
  checkLocation(location, context.state);
}

function checkInventoryRoot(node, { evidence, properties }, inventory) {
  check(node.kind === 'artifact');
  check(node.identity.strategy === 'content-digest');
  check(node.identity.sha256 === inventory.root);
  check(evidence.artifact.available === true);
  check(evidence.artifact.sha256 === inventory.root);
  check(evidence.artifact.artifact_id === `art_${inventory.root}`);
  check(evidence.state === 'observed');
  check(evidence.authority === 'artifact-bytes');
  check(evidence.confidence === 'exact');
  check(properties.format === inventory.format);
  check(properties.bytes === inventory.bytes);
  check(properties.inventory_artifact_id === inventory.inventoryId);
  check(properties.inventory_manifest_id === inventory.manifest);
  check(properties.inventory_graph_sha256 === inventory.graphSha);
}

function checkInventory(result, host) {
  const { graph, root_artifact_sha256: root, inventory_graph_sha256: graphSha } = result;
  const inventoryId = tag('art', { sha256: root });
  const manifest = tag('agm', { graph_sha256: graphSha, root_artifact_id: inventoryId });
  check(result.inventory_manifest_id === manifest);
  check(matches(result.limitations, graph.limitations));
  const inventory = { root, graphSha, inventoryId, manifest, format: host.artifactFormat,
    bytes: host.artifactFormat === 'asar' ? host.artifactBytes : 0 };
  let found = false;
  const ids = new Set();
  for (const node of graph.nodes) {
    check(Array.isArray(node.observations));
    check(node.observations.length > 0);
    for (const observation of node.observations) {
      checkObservation(observation, node.node_id, ids);
      // Package entry points may be the graph roots. Locate the inventory by observation.
      if (observation.evidence.extractor.operation === 'inventory-root') {
        check(!found);
        checkInventoryRoot(node, observation, inventory);
        found = true;
      }
    }
  }
  check(found);
}

function collectContextStates(graph) {
  const contexts = new Map();
  check(Array.isArray(graph.evidence_contexts));
  check(Array.isArray(graph.unknowns));
  check(Array.isArray(graph.fingerprints));
  for (const { context_id: id, ...context } of graph.evidence_contexts) {
    check(!contexts.has(id));
    check(id === tag('jsrg_evidence', context));
    checkContext(context);
    contexts.set(id, context.state);
  }
  const used = new Set();
  for (const list of [graph.nodes, graph.relations, graph.unknowns, graph.fingerprints]) {
    for (const { evidence } of list) {
      exact(evidence, ['context_id', 'location']);
      check(contexts.has(evidence.context_id));
      checkLocation(evidence.location, contexts.get(evidence.context_id));
      used.add(evidence.context_id);
    }
  }
  check(used.size === contexts.size);
  return contexts;
}

function checkUnknowns(facts, nodes, contexts) {
  const unknowns = new Map();
  for (const { unknown_id: id, ...fact } of facts) {
    check(!unknowns.has(id));
    check(id === tag('jsrg_unknown', fact));
    check(families.includes(fact.family));
    check(fact.node_id === null || nodes.has(fact.node_id));
    check(Array.isArray(fact.candidate_node_ids));
    check(fact.candidate_node_ids.every(candidate => nodes.has(candidate)));
    check(uncertainStates.includes(contexts.get(fact.evidence.context_id)));
    check(nonempty(fact.reason));
    check(nonempty(fact.detail));
    check(Array.isArray(fact.relation_kinds));
    check(fact.relation_kinds.length > 0);
    check(fact.relation_kinds.every(kind => familyOf.get(kind) === fact.family));
    unknowns.set(id, fact.family);
  }
  return unknowns;
}

function checkFingerprints(fingerprints, functions) {
  const fingerprintIds = new Set();
  for (const fingerprint of fingerprints) {
    const { function_node_id, algorithm, fingerprint_sha256, fingerprint_id, components, status, limitations } = fingerprint;
    check(functions.has(function_node_id));
    check(algorithm === 'rea.javascript-semantic-function');
    check(!fingerprintIds.has(fingerprint_id));
    fingerprintIds.add(fingerprint_id);
    check(plain(components));
    check(hash(canonical(components)) === fingerprint_sha256);
    check(fingerprint_id === tag('jsrg_fingerprint', { function_node_id, algorithm, fingerprint_sha256 }));
    // Both pinned producer schemas require an explicit coverage state and
    // limitations for an incomplete fingerprint, even when its digest matches.
    check(['complete', 'partial', 'unavailable'].includes(status));
    check(Array.isArray(limitations));
    check(limitations.every(nonempty));
    if (status !== 'complete') check(limitations.length > 0);
  }
}

function checkReferences(graph, nodes) {
  const contexts = collectContextStates(graph);
  const functions = new Set(graph.nodes.filter(node => node.kind === 'function').map(node => node.node_id));
  for (const node of graph.nodes) check(node.function_node_id === null || functions.has(node.function_node_id));
  for (const relation of graph.relations) {
    check(relation.source_node_id !== relation.target_node_id);
    check(['resolved', 'candidate'].includes(relation.resolution));
    if (relation.resolution === 'candidate') check(contexts.get(relation.evidence.context_id) !== 'observed');
  }
  const unknowns = checkUnknowns(graph.unknowns, nodes, contexts);
  checkFingerprints(graph.fingerprints, functions);
  return unknowns;
}

function incompleteFamilies(coverage, unknowns) {
  const incomplete = new Set(unknowns.values());
  const omitted = coverage.omitted_unknown_occurrences;
  if (omitted !== undefined) {
    check(Array.isArray(omitted));
    check(omitted.length > 0);
    check(coverage.truncated);
    for (const entry of omitted) {
      check(families.includes(entry.family));
      check(nonempty(entry.reason));
      check(count(entry.occurrences));
      check(entry.occurrences > 0);
      incomplete.add(entry.family);
    }
  }
  return incomplete;
}

function retainedRelations(relations) {
  const retained = new Map(families.map(name => [name, 0]));
  for (const { relation } of relations) {
    const family = familyOf.get(relation);
    check(family !== undefined);
    retained.set(family, retained.get(family) + 1);
  }
  return retained;
}

function checkFamily(family, pending, incomplete, retained) {
  check(['complete', 'partial', 'unknown', 'unsupported'].includes(family.status));
  check(count(family.retained_relations));
  check(nullableCount(family.omitted_relations));
  check(Array.isArray(family.unknown_ids));
  for (const id of family.unknown_ids) {
    check(pending.get(id) === family.family);
    check(pending.delete(id));
  }
  if (family.status === 'complete') {
    check(family.omitted_relations === 0);
    check(!incomplete.has(family.family));
  }
  check(family.retained_relations === retained.get(family.family));
}

function checkFamilies(graph, unknowns) {
  const { coverage } = graph;
  check(Array.isArray(coverage.families));
  check(coverage.families.length === families.length);
  const incomplete = incompleteFamilies(coverage, unknowns);
  const retained = retainedRelations(graph.relations);
  const pending = new Map(unknowns);
  let omittedTotal = 0;
  let allKnown = true;
  for (const [index, family] of coverage.families.entries()) {
    check(family.family === families[index]);
    checkFamily(family, pending, incomplete, retained);
    if (family.omitted_relations === null) allKnown = false;
    else omittedTotal += family.omitted_relations;
  }
  check(pending.size === 0);
  check(count(omittedTotal));
  if (coverage.omitted_relations !== null) {
    check(allKnown ? omittedTotal === coverage.omitted_relations : omittedTotal <= coverage.omitted_relations);
  }
}

function checkSemanticCoverage(semantic) {
  const { coverage, limitations } = semantic;
  check(nullableCount(coverage.omitted_nodes));
  check(nullableCount(coverage.omitted_relations));
  if (coverage.truncated) {
    check(coverage.omitted_nodes !== 0 || coverage.omitted_relations !== 0 || coverage.omitted_unknown_occurrences);
  }
  if (coverage.status !== 'complete') check(limitations.length > 0);
  else {
    check(coverage.omitted_nodes === 0);
    check(coverage.omitted_relations === 0);
    check(!coverage.omitted_unknown_occurrences);
    check(coverage.families.every(family => family.status === 'complete'));
  }
}

function checkGraphs(result, host) {
  const { graph, semantic_graph: semantic, root_artifact_sha256: root } = result;
  const applicationNodes = graphNodes(graph, 'jag', 'JavaScriptApplicationGraph');
  check(semantic.application_graph_id === graph.graph_id);
  check(semantic.root_artifact_sha256 === root);
  const nodes = graphNodes(semantic, 'jsrg', 'JavaScriptSemanticRelationGraph');
  edges(graph.edges, 'edge_id', 'jag_edge', applicationNodes);
  edges(semantic.relations, 'relation_id', 'jsrg_relation', nodes);
  checkInventory(result, host);
  for (const node of semantic.nodes) {
    check(Array.isArray(node.application_node_ids));
    check(node.application_node_ids.every(id => applicationNodes.has(id)));
  }
  checkCoverage(graph.coverage, graph.limitations);
  checkFamilies(semantic, checkReferences(semantic, nodes));
  checkSemanticCoverage(semantic);
  // Even complete static graphs cannot establish runtime behavior or full coverage.
  const { coverage } = semantic;
  const statuses = [graph.coverage.status, coverage.status, ...coverage.families.map(family => family.status)];
  return statuses.some(status => !['complete', 'partial'].includes(status)) ? 'unknown' : 'partial';
}

const statKeys = ['relevant_files', 'nested_asar_containers', 'text_bytes_read', 'invalid_utf8_files',
  'parsed_javascript_files', 'skipped_javascript_files', 'visited_ast_nodes', 'findings', 'modules', 'parse_failures'];
const summaryKeys = ['browser_windows', 'explicit_web_preferences', 'preload_entrypoints',
  'context_bridge_apis', 'exposed_api_members', 'sender_validation_observations', 'utility_processes',
  'resolved_utility_entrypoints', 'native_addon_bindings', 'resolved_native_addon_bindings', 'protocol_registrations'];
const ipcKeys = ['operations', 'literal_channels', 'dynamic_channel_operations', 'renderer_transmissions',
  'renderer_listeners', 'main_handlers', 'paired_renderer_transmissions',
  'ambiguous_renderer_transmissions', 'unpaired_literal_renderer_transmissions'];

function checkStatistics(stats) {
  exact(stats, statKeys);
  check(statKeys.every(key => count(stats[key])));
  check(stats.parsed_javascript_files <= stats.relevant_files);
  check(stats.skipped_javascript_files <= stats.relevant_files);
  check(stats.invalid_utf8_files <= stats.relevant_files);
}

function checkSummary(summary) {
  exact(summary, [...summaryKeys, 'ipc'], ['v8_cached_data_compilations', 'electron_semantics', 'unproven']);
  exact(summary.ipc, ipcKeys);
  check(summaryKeys.every(key => count(summary[key])));
  check(ipcKeys.every(key => count(summary.ipc[key])));
  const ipc = summary.ipc;
  check([ipc.literal_channels, ipc.dynamic_channel_operations, ipc.renderer_transmissions,
    ipc.renderer_listeners, ipc.main_handlers].every(n => n <= ipc.operations));
  check([ipc.paired_renderer_transmissions, ipc.ambiguous_renderer_transmissions,
    ipc.unpaired_literal_renderer_transmissions].every(n => n <= ipc.renderer_transmissions));
  const electron = summary.electron_semantics;
  check(electron === undefined || ['recovered', 'partial', 'empty'].includes(electron));
}

function unselectedFileCount(selection, relevant) {
  if (selection === undefined) return null;
  check(count(selection.unselected_files) && selection.unselected_files <= relevant);
  const paths = selection.requested_paths;
  check(Array.isArray(paths) && paths.length > 0 && paths.every(nonempty));
  return selection.unselected_files;
}

function project(result, host) {
  const { graph, semantic_graph: semantic, statistics: stats, summary } = result;
  const coverage = checkGraphs(result, host);
  checkStatistics(stats);
  checkSummary(summary);
  const electron = summary.electron_semantics;
  const hasIpcCoverage = electron === 'recovered' || electron === 'partial';
  return {
    coverage,
    observed: { applicationNodes: graph.nodes.length, applicationEdges: graph.edges.length,
      semanticNodes: semantic.nodes.length, semanticRelations: semantic.relations.length,
      semanticUnknowns: semantic.unknowns.length, limitationCount: result.limitations.length },
    analysis: { modules: stats.modules, parsedFiles: stats.parsed_javascript_files, skippedFiles: stats.skipped_javascript_files,
      parseFailures: stats.parse_failures, invalidUtf8Files: stats.invalid_utf8_files,
      unselectedFiles: unselectedFileCount(result.source_selection, stats.relevant_files),
      electronCoverage: electron ?? 'unknown',
      ipcOperations: hasIpcCoverage ? summary.ipc.operations : null },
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
  const ref = `rea:${hash(canonical(payload))}`;
  const node = readEvidenceNodeInput({ type: 'observation', ref, payload });
  const observation = { source: 'integration', sourceEventId: ref, severity: 'low',
    observedAt: host.observedAt, evidenceRefs: [ref],
    summary: 'Review a static JavaScript analysis against the approved build. Runtime behavior remains unverified.' };
  return { status: 'REVIEW_ONLY', node, observation, ...boundary };
}

function validatedHost(host) {
  try { return readHost(host); }
  catch { return null; }
}

export function reviewReaEvidence(host, reportBytes, archiveBytes) {
  const input = validatedHost(host);
  if (input === null) return { status: 'DISABLED', ...boundary };
  try { return review(input, reportBytes, archiveBytes); }
  catch { return { status: 'REJECTED', ...boundary }; }
}
