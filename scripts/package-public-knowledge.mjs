import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const root = 'https://glorifier.pages.dev/knowledge/';
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
const html = (title, body, canonical) => '<!doctype html>\n<html lang="en"><head>' +
  '<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
  (canonical ? '<link rel="canonical" href="' + canonical + '">' : '<meta name="robots" content="noindex">') +
  '<title>' + esc(title) + '</title></head><body><main>' + body + '</main></body></html>\n';

export function packagePublicKnowledge(catalog, vocabulary) {
  if (sha256(catalog) !== '9319cfca55abd727d5c8bd581edefd3c308e8c57fe27a5e055570f0fb939e6d1' ||
      sha256(vocabulary) !== 'f7d216a1754d69d86269b6c2c849c71233d23bf4718d2b14a6c84c069276a480') {
    throw new Error('Public catalog or vocabulary differs from the reviewed candidate');
  }
  const source = JSON.parse(catalog);
  const lines = Buffer.from(source.hasPart.map((record) =>
    JSON.stringify({ '@context': source['@context'], ...record })).join('\n') + '\n');
  if (sha256(lines) !== 'fe22ac941d06a413e9ec1ae3262efc278d69805596e8188664980a912b864a7a') {
    throw new Error('Public JSONL differs from the reviewed derivative');
  }
  const terms = [...vocabulary.toString('utf8').matchAll(/^\| \x60([A-Za-z][A-Za-z0-9]*)\x60 \| ([^|\n]+) \|$/gm)];
  if (terms.length !== 6) throw new Error('Public vocabulary does not define all six pinned terms');
  const definitions = terms.map(([, id, meaning]) =>
    '<dt id="' + id + '"><code>' + id + '</code></dt><dd>' + esc(meaning) + '</dd>').join('\n');
  const links = source.hasPart.map((work) =>
    '<li><a href="' + esc(work.workExample.url) + '">' + esc(work.name) + '</a></li>').join('\n');
  const assets = new Map();
  const add = (name, mediaType, href, bytes) => assets.set(name, {
    bytes: Buffer.from(bytes), mediaType, href,
  });
  add('index.html', 'text/html', './', html('GLORIFIER public knowledge',
    '<h1>GLORIFIER public knowledge</h1><p>Version ' + esc(source.version) +
    '. This catalog links to pinned public source revisions; it does not verify runtime claims.</p>' +
    '<nav><a href="public-works.jsonld">JSON-LD</a> · <a href="public-works.jsonl">JSON Lines</a> · ' +
    '<a href="manifest.json">Digests</a> · <a href="vocab/">Vocabulary</a> · <a href="sitemap.xml">Sitemap</a></nav>' +
    '<ul>' + links + '</ul>', root));
  add('public-works.jsonld', 'application/ld+json', './public-works.jsonld', catalog);
  add('public-works.jsonl', 'application/x-ndjson', './public-works.jsonl', lines);
  add('vocab/index.html', 'text/html', './vocab/', html('GLORIFIER knowledge vocabulary',
    '<h1>GLORIFIER knowledge vocabulary</h1><p><a href="../">Catalog</a></p><dl>' + definitions + '</dl>', root + 'vocab/'));
  add('sitemap.xml', 'application/xml', './sitemap.xml',
    '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    '<url><loc>' + root + '</loc></url><url><loc>' + root + 'vocab/</loc></url></urlset>\n');
  const files = [...assets.values()].map(({ href, mediaType, bytes }) =>
    ({ href, mediaType, bytes: bytes.length, sha256: sha256(bytes) }));
  add('manifest.json', 'application/json', './manifest.json', JSON.stringify({
    version: source.version, scope: 'Public source bytes; not runtime or deployment evidence', files,
  }, null, 2) + '\n');
  add('404.html', 'text/html', './404.html', html('Knowledge resource not found',
    '<h1>Knowledge resource not found</h1><p><a href="' + root + '">Public knowledge catalog</a></p>'));
  return assets;
}

export function buildRootSitemap(githubPages) {
  const home = githubPages ? 'https://glorifier7.github.io/GLORIFIER/' : new URL('/', root).href;
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    ['project.html', 'store/', 'knowledge/', 'knowledge/vocab/'].map(path =>
      '  <url><loc>' + new URL(path, home).href + '</loc></url>').join('\n') +
    '\n</urlset>\n';
}

export async function writeKnowledgeBuild({ sources, output, githubPages = false }) {
  const inputs = await Promise.all(['public-works.jsonld', 'VOCABULARY.md'].map(name =>
    readFile(new URL(name, sources))));
  const assets = packagePublicKnowledge(...inputs);
  const dist = new URL('knowledge/', output);
  // Vite owns dist. Never mix generated assets with pre-existing files.
  await mkdir(dist);
  for (const [name, { bytes }] of assets) {
    const file = new URL(name, dist);
    await mkdir(new URL('./', file), { recursive: true });
    await writeFile(file, bytes, { flag: 'wx' });
  }
  await writeFile(new URL('sitemap.xml', output), buildRootSitemap(githubPages));
  if (!githubPages) {
    await writeFile(new URL('robots.txt', output),
      'User-agent: *\nSitemap: https://glorifier.pages.dev/sitemap.xml\n', { flag: 'wx' });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await writeKnowledgeBuild({
    sources: new URL('../docs/knowledge/', import.meta.url),
    output: new URL('../dist/', import.meta.url),
    githubPages: process.env.GITHUB_PAGES_BUILD === 'true' && process.env.CLOUDFLARE_BUILD !== 'true',
  });
}
