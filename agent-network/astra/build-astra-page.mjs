#!/usr/bin/env node
// Builds agent-network/astra/GLORIFIER-Astra.html from repository sources so the
// offline Astra page cannot drift from the handoff ledger, the record schema or
// the shared validator. Offline and dependency-free: it reads local files only,
// makes no network request and runs no model.
//
//   node agent-network/astra/build-astra-page.mjs           # check (default)
//   node agent-network/astra/build-astra-page.mjs --write   # regenerate
//
// The page's Content-Security-Policy allows exactly one script, by SHA-256
// hash, so the hash is recomputed here from the generated module script.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { projectHandoffs, SCHEMA_PATH } from './astra-core.mjs';

export const ROOT = new URL('../../', import.meta.url);
export const LEDGER_PATH = 'docs/operations/agent-handoff-ledger.json';
export const PAGE_PATH = 'agent-network/astra/GLORIFIER-Astra.html';
const TEMPLATE_PATH = 'agent-network/astra/astra-page.template.html';
const CORE_PATH = 'agent-network/astra/astra-core.mjs';
const ROLE_PATH = 'agent-network/astra/astra-role.json';
const MODULE_SCRIPT = /<script type="module">([\s\S]*?)<\/script>/g;

const read = (path, root) => readFileSync(new URL(path, root));

function replaceOnce(text, token, value) {
  const at = text.indexOf(token);
  if (at === -1 || text.indexOf(token, at + token.length) !== -1) {
    throw new Error(`Template must contain ${token} exactly once`);
  }
  return text.slice(0, at) + value + text.slice(at + token.length);
}

// JSON inside <script type="application/json"> must never close the element.
const embedJson = (value) => JSON.stringify(value)
  .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
  .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

export const scriptHash = (source) => 'sha256-' + createHash('sha256').update(source, 'utf8').digest('base64');

export function moduleScripts(html) {
  return [...html.matchAll(MODULE_SCRIPT)].map((match) => match[1]);
}

export function renderAstraPage(root = ROOT) {
  const role = JSON.parse(read(ROLE_PATH, root).toString('utf8'));
  const schema = JSON.parse(read(SCHEMA_PATH, root).toString('utf8'));
  const ledgerBytes = new Uint8Array(read(LEDGER_PATH, root));
  // projectHandoffs throws on an invalid or ambiguous ledger, so a bad ledger
  // fails the build instead of producing a misleading page.
  const projection = projectHandoffs(ledgerBytes, schema, role.id);
  const context = {
    brief: {
      role,
      ledger_sha256: createHash('sha256').update(ledgerBytes).digest('hex'),
      ...projection,
    },
    schema,
  };
  let html = read(TEMPLATE_PATH, root).toString('utf8');
  html = replaceOnce(html, '__ASTRA_CONTEXT__', embedJson(context));
  html = replaceOnce(html, '__ASTRA_CORE__\n', read(CORE_PATH, root).toString('utf8'));
  const scripts = moduleScripts(html);
  if (scripts.length !== 1) throw new Error('The page must contain exactly one module script');
  if (/<\/script/i.test(scripts[0])) throw new Error('The module script must not contain a closing script tag');
  return replaceOnce(html, '__ASTRA_SCRIPT_HASH__', scriptHash(scripts[0]));
}

function main(argv) {
  const write = argv.includes('--write');
  const target = new URL(PAGE_PATH, ROOT);
  const page = renderAstraPage();
  if (write) {
    writeFileSync(target, page);
    console.log(`Wrote ${PAGE_PATH}`);
    return 0;
  }
  let committed = '';
  try { committed = readFileSync(target, 'utf8'); } catch { /* reported below */ }
  if (committed !== page) {
    console.error(`${PAGE_PATH} is stale. Run: node agent-network/astra/build-astra-page.mjs --write`);
    return 1;
  }
  console.log(`${PAGE_PATH} matches the ledger, schema and shared validator.`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
