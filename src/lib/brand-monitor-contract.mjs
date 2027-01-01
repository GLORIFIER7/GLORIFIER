// Shared with the dependency-free scheduled scanner. IDs and exact phrases
// must fit the observation API, and phrases must be safe in a quoted search.
export const MAX_MONITORED_TERMS = 50;
// GitHub excludes qualifiers from its 256-character REST search limit.
// Reserve the two literal quotes that the scanner puts around the phrase.
// https://docs.github.com/en/rest/search/search#limitations-on-query-length
export const MAX_BRAND_PHRASE_LENGTH = 256 - 2;

export function isBrandTermId(value) {
  return typeof value === 'string' && value.length <= 128 && value.trim().length > 0 &&
    !value.includes(String.fromCharCode(0)) && !/\p{Surrogate}/u.test(value);
}

export function isBrandPhrase(value) {
  return typeof value === 'string' && value.length <= 2 * MAX_BRAND_PHRASE_LENGTH &&
    Array.from(value).length <= MAX_BRAND_PHRASE_LENGTH && value.trim().length > 0 &&
    !/["\\\x00-\x1f\x7f\p{Surrogate}]/u.test(value);
}
