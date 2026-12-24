/**
 * Typed facade for shared linear-time helpers in the Node/browser utility module.
 * Keep shared implementations in scripts/linear-string.mjs so script and app
 * code exercise the same implementation.
 */
import {
  extractFirstFencedContent,
  hasFingerprintAssetSegment,
  stripOuterCodeFence,
  stripTrailingCharacter,
  stripTrailingSlashes,
} from '../../scripts/linear-string.mjs';

export {
  extractFirstFencedContent,
  hasFingerprintAssetSegment,
  stripOuterCodeFence,
  stripTrailingCharacter,
  stripTrailingSlashes,
};

export function stripTrailingZeros(value: string): string {
  return stripTrailingCharacter(value, '0');
}

export function stripBase64Padding(value: string): string {
  return stripTrailingCharacter(value, '=');
}

export function stripHtmlTags(value: string): string {
  let result = '';
  let index = 0;

  while (index < value.length) {
    if (value[index] === '<') {
      const closing = value.indexOf('>', index + 1);
      if (closing < 0) {
        result += value.slice(index);
        break;
      }
      if (closing > index + 1) {
        result += ' ';
        index = closing + 1;
        continue;
      }
    }

    result += value[index];
    index += 1;
  }

  return result;
}

export function extractGreedyBracedText(value: string): string | null {
  const opening = value.indexOf('{');
  const closing = value.lastIndexOf('}');
  if (opening < 0 || closing < opening) return null;
  return value.slice(opening, closing + 1);
}

export function extractAngleBracketContent(value: string): string | null {
  let searchFrom = 0;

  while (searchFrom < value.length) {
    const opening = value.indexOf('<', searchFrom);
    if (opening < 0) return null;
    const closing = value.indexOf('>', opening + 1);
    if (closing < 0) return null;
    if (closing > opening + 1) return value.slice(opening + 1, closing);
    searchFrom = closing + 1;
  }

  return null;
}


/** Recover a single JSON object from a raw or wrapped model response; primitives are not records. */
export function parseResearchJsonObject(text: string): Record<string, unknown> {
  const parse = (candidate: string): { valid: boolean; object: Record<string, unknown> | null } => {
    try {
      const parsed: unknown = JSON.parse(candidate);
      return {
        valid: true,
        object: parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
          ? parsed as Record<string, unknown> : null,
      };
    } catch {
      return { valid: false, object: null };
    }
  };
  const parseWrapped = (candidate: string): Record<string, unknown> | null => {
    const parsed = parse(candidate);
    // A valid array or primitive is not a dossier, even if it contains braces.
    if (parsed.valid) return parsed.object;
    const braced = extractGreedyBracedText(candidate);
    return braced === null ? null : parse(braced).object;
  };
  const raw = parse(text);
  if (raw.valid) return raw.object ?? {};

  // Inspect complete Markdown fences in source order without rescanning the
  // entire response for each invalid candidate. Ignore non-JSON fence bodies.
  let opening: { language: string; start: number } | null = null;
  let outsideStart = 0;
  let outsideObject: Record<string, unknown> | null = null;
  let offset = 0;
  for (const line of text.split('\n')) {
    const lineStart = offset;
    offset += line.length + 1;
    const fenceIndex = line.indexOf('```');
    if (fenceIndex < 0) continue;
    if (opening === null) {
      // Preserve inline openings such as "Model response: ```json", not
      // just standalone Markdown headings. Unknown fence bodies are ignored.
      outsideObject ??= parseWrapped(text.slice(outsideStart, lineStart + fenceIndex));
      opening = { language: line.slice(fenceIndex + 3).trim().toLowerCase(), start: offset };
    } else if (line.trim() === '```') {
      if (opening.language === 'json') {
        const dossier = parseWrapped(text.slice(opening.start, lineStart));
        if (dossier !== null) return dossier;
      }
      opening = null;
      outsideStart = offset;
    }
  }
  if (opening !== null) return outsideObject ?? {};
  return outsideObject ?? parseWrapped(text.slice(outsideStart)) ?? {};
}
