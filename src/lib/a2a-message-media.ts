// A2A advertises text and structured JSON intake; no file fetching or binary execution.
type MediaClassification = 'supported' | 'unsupported' | 'malformed';
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const hasOwn = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key);

export function classifyA2APartMedia(part: unknown): MediaClassification {
  if (!isRecord(part)) return 'malformed';
  const fields = ['text', 'raw', 'url', 'data'].filter(key => hasOwn(part, key));
  if (fields.length !== 1 || (hasOwn(part, 'metadata') && !isRecord(part.metadata)) ||
      (hasOwn(part, 'mediaType') && typeof part.mediaType !== 'string')) return 'malformed';
  const field = fields[0];
  if (field !== 'data' && typeof part[field] !== 'string') return 'malformed';
  if (field === 'raw' || field === 'url') return 'unsupported';
  const expected = field === 'text' ? 'text/plain' : 'application/json';
  const declared = typeof part.mediaType === 'string' ? part.mediaType.split(';')[0].trim().toLowerCase() : expected;
  return declared === expected ? 'supported' : 'unsupported';
}
