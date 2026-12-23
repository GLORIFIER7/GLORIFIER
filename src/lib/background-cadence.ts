// Shared default only for optional, passive discovery/observation timers.
// This is not an availability, authorization, or database auto-suspend guarantee.
export const BACKGROUND_INTERVAL_MS = 30 * 60 * 1000;

// Node timers clamp an out-of-range duration to 1 ms. Fall back instead of
// accidentally turning an invalid configuration into a tight polling loop.
const MAX_TIMER_INTERVAL_MS = 2_147_483_647;
export function getPassiveBackgroundIntervalMs(raw: string | undefined): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0 || value > MAX_TIMER_INTERVAL_MS) {
    return BACKGROUND_INTERVAL_MS;
  }
  return Math.max(60_000, Math.floor(value));
}
