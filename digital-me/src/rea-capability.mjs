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
  if (!record || typeof record !== 'object' || types.isProxy(record) || Array.isArray(record)) return;
  return dataField(record, key);
}

const result = status => ({ status, evidence: 'NOT VERIFIED', executionAuthorized: false,
  writeAuthorized: false, paidInferenceAuthorized: false });

// The trusted host must independently verify these observations. They are not GEAS grants.
export function assessReaDiscovery(observations, catalog) {
  const checks = ['enabled', 'isolationVerified', 'integrityVerified', 'zeroCostVerified',
    'networkDisabled', 'credentialsAbsent'];
  if (!checks.every(key => own(observations, key) === true) ||
    own(observations, 'packageVersion') !== REA.packageVersion ||
    own(observations, 'sourceSha') !== REA.sourceSha) return result('DISABLED');
  const tools = own(catalog, 'tools');
  if (types.isProxy(tools) || !Array.isArray(tools) || tools.length > 1024) return result('CATALOG_UNVERIFIED');
  const names = new Set();
  for (let i = 0; i < tools.length; i++) {
    const name = own(dataField(tools, i), 'name');
    if (typeof name !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/u.test(name) || names.has(name)) {
      return result('CATALOG_UNVERIFIED');
    }
    names.add(name);
  }
  return result(names.has(REA.tool) ? 'CATALOG_OBSERVED' : 'CATALOG_UNVERIFIED');
}
