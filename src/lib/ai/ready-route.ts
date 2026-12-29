import { getConnectedProviders, getProviderCircuitStatus, isProviderReadyForInference, normalizeRequestedModel } from './registry';

/** Where a request would go now, or null. Mirrors the choice in executeThroughProviderRegistry and asks no model. */
export function readyModelRoute(requiredProvider?: string): { provider: string; model: string } | null {
  const coolingDown = new Set(getProviderCircuitStatus().filter((entry) => entry.circuit === 'cooldown').map((entry) => entry.id));
  for (const provider of getConnectedProviders()) {
    if (requiredProvider && provider.id !== requiredProvider) continue;
    const model = normalizeRequestedModel(provider.models()[0]);
    if (model && !coolingDown.has(provider.id) && isProviderReadyForInference(provider, model)) return { provider: provider.name, model };
  }
  return null;
}
