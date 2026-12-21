#!/usr/bin/env node
// Keeps agent-network/astra/GLORIFIER-Astra.html in step with the repository.
// The page is the single source of the Astra role, its view code and the shared
// handoff validator (the block between BEGIN ASTRA CORE and END ASTRA CORE).
// This script refreshes only the page's derived data: the embedded handoff
// record schema, the ledger SHA-256 and Astra's projection of the ledger, and
// the Content-Security-Policy hashes of the page's one script and one style
// element. Offline and dependency-free: local files only, no network, no model.
//
//   node agent-network/astra/build-astra-page.mjs           # check (default)
//   node agent-network/astra/build-astra-page.mjs --write   # refresh in place
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ROOT = new URL('../../', import.meta.url);
export const LEDGER_PATH = 'docs/operations/agent-handoff-ledger.json';
export const SCHEMA_PATH = 'agent-network/agent-handoff-record.schema.json';
export const PAGE_PATH = 'agent-network/astra/GLORIFIER-Astra.html';

// Case-insensitive, and closing tags may carry whitespace or junk, as HTML parsers
// allow, so a script or style element can never escape these checks.
const CONTEXT = /(<script id="context" type="application\/json">)([\s\S]*?)(<\/script[^>]*>)/gi;
const MODULE = /<script type="module">([\s\S]*?)<\/script[^>]*>/gi;
const STYLE = /<style>([\s\S]*?)<\/style[^>]*>/gi;
const ANY_SCRIPT = /<script\b/gi;
const ANY_STYLE = /<style\b/gi;
const CORE = /\n\/\/ BEGIN ASTRA CORE\n([\s\S]*?\n)\/\/ END ASTRA CORE\n/g;

const read = (path, root) => readFileSync(new URL(path, root));

function only(pattern, text, what) {
  const matches = [...text.matchAll(pattern)];
  if (matches.length !== 1) throw new Error(`The page must contain exactly one ${what}`);
  return matches[0];
}

export const sha256Source = (source) => 'sha256-' + createHash('sha256').update(source, 'utf8').digest('base64');
export const moduleScript = (html) => only(MODULE, html, 'module script')[1];
export const styleSheet = (html) => only(STYLE, html, 'style element')[1];
export const contextOf = (html) => JSON.parse(only(CONTEXT, html, 'JSON context')[2]);

// Load the shared validator straight from the page, so Node and the browser run
// the same code. The block has no imports and only declarations and exports.
export async function loadAstraCore(root = ROOT) {
  const source = only(CORE, moduleScript(read(PAGE_PATH, root).toString('utf8')), 'ASTRA CORE block')[1];
  return import('data:text/javascript;base64,' + Buffer.from(source, 'utf8').toString('base64'));
}

// JSON inside <script type="application/json"> must never close the element.
const embedJson = (value) => JSON.stringify(value)
  .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
  .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

export async function renderAstraPage(root = ROOT) {
  const current = read(PAGE_PATH, root).toString('utf8');
  if (current.match(ANY_SCRIPT)?.length !== 2 || current.match(ANY_STYLE)?.length !== 1) {
    throw new Error('The page may hold only the JSON context, one module script and one style element');
  }
  const { projectHandoffs, SCHEMA_PATH: coreSchemaPath } = await loadAstraCore(root);
  if (coreSchemaPath !== SCHEMA_PATH) throw new Error('Shared validator names another schema');
  const schema = JSON.parse(read(SCHEMA_PATH, root).toString('utf8'));
  const ledgerBytes = new Uint8Array(read(LEDGER_PATH, root));
  const { role } = contextOf(current).brief;
  // projectHandoffs throws on an invalid or ambiguous ledger, so a bad ledger
  // fails the refresh instead of producing a misleading page.
  const projection = projectHandoffs(ledgerBytes, schema, role.id);
  const context = {
    brief: { role, ledger_sha256: createHash('sha256').update(ledgerBytes).digest('hex'), ...projection },
    schema,
  };
  let html = current.replace(CONTEXT, (_, open, __, close) => open + embedJson(context) + close);
  const script = moduleScript(html);
  if (/<\/script/i.test(script)) throw new Error('The module script must not contain a closing script tag');
  const csp = only(/<meta http-equiv="Content-Security-Policy" content="[^"]*">/g, html, 'CSP meta element')[0];
  const refreshed = csp
    .replace(/script-src '[^']*'/, `script-src '${sha256Source(script)}'`)
    .replace(/style-src '[^']*'/, `style-src '${sha256Source(styleSheet(html))}'`);
  html = html.replace(csp, () => refreshed);
  return html;
}

async function main(argv) {
  const target = new URL(PAGE_PATH, ROOT);
  const page = await renderAstraPage();
  if (argv.includes('--write')) {
    writeFileSync(target, page);
    console.log(`Refreshed ${PAGE_PATH}`);
    return 0;
  }
  if (readFileSync(target, 'utf8') !== page) {
    console.error(`${PAGE_PATH} is stale. Run: node agent-network/astra/build-astra-page.mjs --write`);
    return 1;
  }
  console.log(`${PAGE_PATH} matches the ledger, the schema and its own CSP hashes.`);
  return 0;
}

// Compare real paths so the check still runs from a symlinked checkout.
if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  process.exitCode = await main(process.argv.slice(2));
}
