import { stripTrailingSlashes } from '../linear-string.js';

/**
 * Ollama serves two interfaces from one address: its own under `/api` and an OpenAI-compatible one
 * under `/v1`. `OLLAMA_BASE_URL` may name either, so each caller derives the one it needs. Using the
 * value as it stands asks for `/v1/api/tags` or `/chat/completions`, which Ollama answers with 404.
 */
export function ollamaServerUrl(baseUrl: string): string {
  const url = new URL(baseUrl.trim());
  url.search = '';
  url.hash = '';
  url.pathname = stripTrailingSlashes(url.pathname).replace(/\/v1$/, '');
  return stripTrailingSlashes(url.toString());
}

export const ollamaOpenAIUrl = (baseUrl: string): string => `${ollamaServerUrl(baseUrl)}/v1`;

/** Ollama lists `qwen3` as `qwen3:latest` and accepts either name, so both count as available. */
export function ollamaModelNames(listed: readonly string[]): string[] {
  return [...new Set(listed.flatMap(name => name.endsWith(':latest') ? [name, name.slice(0, -':latest'.length)] : [name]))];
}
