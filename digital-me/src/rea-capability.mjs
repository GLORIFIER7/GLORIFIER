// Advisory evidence boundary only. Never installs, launches, invokes or authorizes REA.
export const REA = Object.freeze({ packageName: 'rea-agents', packageVersion: '7.0.0',
  sourceSha: 'aad8b47f7eea3c2208eeac4baf8d0dff9d3374f4', enabledByDefault: false,
  tool: 'analyze_javascript_application', transport: 'stdio' });
const own = (record, key) => record !== null && typeof record === 'object' &&
  !Array.isArray(record) && Object.hasOwn(record, key) ? record[key] : undefined;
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
  if (!Array.isArray(tools) || tools.length > 1024) return result('CATALOG_UNVERIFIED');
  let matches = 0;
  for (let i = 0; i < tools.length; i++) {
    // Indexed validation rejects sparse entries; filter/every would skip them.
    const name = Object.hasOwn(tools, i) ? own(tools[i], 'name') : undefined;
    if (typeof name !== 'string' || !name.trim()) return result('CATALOG_UNVERIFIED');
    if (name === REA.tool) matches++;
  }
  return result(matches === 1 ? 'CATALOG_OBSERVED' : 'CATALOG_UNVERIFIED');
}
