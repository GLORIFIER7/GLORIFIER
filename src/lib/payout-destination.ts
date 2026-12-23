/** Remove the spaces and hyphens people type in a mobile number. */
export function normalizeGcashNumber(value: string): string {
  return value.replace(/[\s-]/g, '');
}

/** A GCash account is a Philippine mobile number in local form: 09 and nine more digits. */
export function isValidGcashNumber(value: string): boolean {
  return /^09\d{9}$/.test(normalizeGcashNumber(value));
}
