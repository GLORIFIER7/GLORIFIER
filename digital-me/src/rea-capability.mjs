// Advisory evidence boundary only. Never installs, launches, invokes or authorizes REA.
import { types } from 'node:util';

export const REA = Object.freeze({ packageName: 'rea-agents', packageVersion: '7.0.0',
  sourceSha: 'aad8b47f7eea3c2208eeac4baf8d0dff9d3374f4', enabledByDefault: false,
  tool: 'analyze_javascript_application', transport: 'stdio' });

function dataField(record, key) {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

function own(record, key) {
  if (!record || typeof record !== 'object' || types.isProxy(record) || Array.isArray(record)) return undefined;
  return dataField(record, key);
}

const result = status => ({ status, evidence: 'NOT VERIFIED', executionAuthorized: false,
  writeAuthorized: false, paidInferenceAuthorized: false });

function readyForDiscovery(observations) {
  const checks = ['enabled', 'isolationVerified', 'integrityVerified', 'zeroCostVerified',
    'networkDisabled', 'credentialsAbsent'];
  return checks.every(key => own(observations, key) === true) &&
    own(observations, 'packageVersion') === REA.packageVersion &&
    own(observations, 'sourceSha') === REA.sourceSha;
}

function validToolName(name) {
  return typeof name === 'string' && /^[A-Za-z0-9._-]{1,128}$/u.test(name);
}

function hasExpectedTool(tools) {
  const names = new Set();
  for (let index = 0; index < tools.length; index++) {
    const name = own(dataField(tools, index), 'name');
    if (!validToolName(name) || names.has(name)) return false;
    names.add(name);
  }
  return names.has(REA.tool);
}

function boundedCatalog(tools) {
  return !types.isProxy(tools) && Array.isArray(tools) && tools.length <= 1024;
}

// The trusted host must independently verify these observations. They are not GEAS grants.
export function assessReaDiscovery(observations, catalog) {
  if (!readyForDiscovery(observations)) return result('DISABLED');
  const tools = own(catalog, 'tools');
  if (!boundedCatalog(tools)) return result('CATALOG_UNVERIFIED');
  return result(hasExpectedTool(tools) ? 'CATALOG_OBSERVED' : 'CATALOG_UNVERIFIED');
}
