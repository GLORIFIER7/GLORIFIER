import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as pkg from './package-public-knowledge.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fixture = new URL('../docs/knowledge/', import.meta.url);
const [catalog, vocab] = await Promise.all(['public-works.jsonld','VOCABULARY.md'].map(name => readFile(new URL(name,fixture))));
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(),'knowledge-test-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const sources = pathToFileURL(join(dir,'source') + '/');
  const output = pathToFileURL(join(dir,'dist') + '/');
  await mkdir(sources);
  await mkdir(output);
  await writeFile(new URL('public-works.jsonld',sources),catalog);
  await writeFile(new URL('VOCABULARY.md',sources),vocab);
  return {sources, output};
}

test('approved sources produce identical bytes, consistent JSONL and matching manifest digests', () => {
  const a = pkg.packagePublicKnowledge(catalog,vocab);
  assert.deepEqual(a,pkg.packagePublicKnowledge(catalog,vocab));
  const manifest = JSON.parse(a.get('manifest.json').bytes);
  const source = JSON.parse(catalog);
  const lines = a.get('public-works.jsonl').bytes.toString().trimEnd().split('\n').map(line => JSON.parse(line));
  assert.equal(lines.length,9);
  assert.deepEqual(lines,source.hasPart.map(record => ({'@context':source['@context'], ...record})));
  assert.equal(manifest.files.length,5);
  for (const item of manifest.files) {
    const asset = [...a.values()].find(value => value.href === item.href);
    assert.ok(asset);
    assert.equal(item.sha256,sha(asset.bytes));
    assert.equal(item.bytes,asset.bytes.length);
    assert.equal(item.mediaType,asset.mediaType);
  }
});

test('modified catalog or vocabulary never packages', () => {
  assert.throws(() => pkg.packagePublicKnowledge(Buffer.concat([catalog, Buffer.from(' ')]),vocab), /differs/);
  assert.throws(() => pkg.packagePublicKnowledge(catalog,Buffer.concat([vocab,Buffer.from(' ')])), /differs/);
});

test('missing source does not create a knowledge directory',async t => {
  const args = await setup(t);
  await rm(new URL('VOCABULARY.md',args.sources));
  await assert.rejects(pkg.writeKnowledgeBuild(args), {code:'ENOENT'});
  assert.deepEqual(await readdir(args.output),[]);
});

test('unexpected files in generated namespace fail the build, without overwriting',async t => {
  const args = await setup(t);
  await mkdir(new URL('knowledge/',args.output));
  const extra = new URL('knowledge/unexpected.txt',args.output);
  await writeFile(extra,'not in the public allowlist');
  await assert.rejects(pkg.writeKnowledgeBuild(args), {code:'EEXIST'});
  assert.deepEqual(await readdir(new URL('knowledge/',args.output)), ['unexpected.txt']);
  assert.equal(await readFile(extra,'utf8'),'not in the public allowlist');
});

test('build emits only approved files and integrates the site-specific root sitemap',async t => {
  const args = await setup(t);
  await pkg.writeKnowledgeBuild({...args,githubPages:true});
  assert.deepEqual((await readdir(new URL('knowledge/',args.output))).sort(),
    ['404.html','index.html','manifest.json','public-works.jsonl','public-works.jsonld','sitemap.xml','vocab'].sort());
  const sitemap = await readFile(new URL('sitemap.xml',args.output),'utf8');
  assert.match(sitemap, /https:\/\/glorifier7\.github\.io\/GLORIFIER\/project\.html/);
  assert.match(sitemap, /https:\/\/glorifier7\.github\.io\/GLORIFIER\/knowledge\//);
  assert.match(pkg.buildRootSitemap(false), /https:\/\/glorifier\.pages\.dev\/knowledge\//);
  await assert.rejects(readFile(new URL('robots.txt',args.output)), {code:'ENOENT'});
  const rootOutput = new URL('site-root/',args.output);
  await mkdir(rootOutput);
  await pkg.writeKnowledgeBuild({...args,output:rootOutput});
  assert.equal(await readFile(new URL('robots.txt',rootOutput),'utf8'),
    'User-agent: *\nSitemap: https://glorifier.pages.dev/sitemap.xml\n');
});

test('the product on sale can be reached from every public entry point', async () => {
  const [store, project, app, readme] = await Promise.all(['public/store/index.html','public/project.html','src/App.tsx','README.md']
    .map(name => readFile(new URL('../'+name,import.meta.url),'utf8')));
  assert.ok(store.includes('class="buy" href="https://glorifier.gumroad.com/l/github-actions-starter-kit"'));
  assert.ok(project.includes('href="store/"'));
  assert.ok(app.includes('href={`${import.meta.env.BASE_URL}store/`}'));
  assert.ok(readme.includes('](https://glorifier.pages.dev/store/)'));
  assert.match(pkg.buildRootSitemap(false), /<loc>https:\/\/glorifier\.pages\.dev\/store\/<\/loc>/);
  assert.match(pkg.buildRootSitemap(true), /<loc>https:\/\/glorifier7\.github\.io\/GLORIFIER\/store\/<\/loc>/);
});

test('Cloudflare media rules and vocabulary anchors agree with the canonical catalog', async () => {
  const assets = pkg.packagePublicKnowledge(catalog,vocab);
  const headers = await readFile(new URL('../public/_headers',import.meta.url),'utf8');
  for (const name of ['public-works.jsonld','public-works.jsonl','manifest.json','sitemap.xml']) {
    assert.ok(headers.includes('/knowledge/'+name+'\n  Content-Type: '+assets.get(name).mediaType+'; charset=utf-8'));
  }
  const source = JSON.parse(catalog);
  assert.equal(source['@context'].g,'https://glorifier.pages.dev/knowledge/vocab#');
  const page = assets.get('vocab/index.html').bytes.toString();
  const terms = new Set(source.hasPart.flatMap(record=>Object.keys(record.workExample)).filter(key=>key.startsWith('g:')));
  assert.equal(terms.size,6);
  for (const term of terms) assert.ok(page.includes('id="'+term.slice(2)+'"'));
});

test('public reference snapshot uses one canonical repository and separates external evidence', async () => {
  const repo = 'https://github.com/GLORIFIER7/GLORIFIER';
  const refs = JSON.parse(await readFile(new URL('public-references.json', fixture), 'utf8'));
  assert.equal(refs.schemaVersion, 1);
  assert.equal(refs.canonicalSlug, 'GLORIFIER7/GLORIFIER');
  assert.equal(refs.canonicalRepository, repo);
  assert.match(refs.repositoryRevision, /^[0-9a-f]{40}$/);
  assert.match(refs.observedAt, /^\d{4}-\d{2}-\d{2}$/);
  const statuses = new Set(['CANONICAL','CANONICAL_LINK_OBSERVED','REACHABLE_NOT_BACKLINKED','EXACT_BYTES_OBSERVED','OWNER_CONFIGURED','INDEXED_STALE_REFERENCE','PROVIDER_SOURCE_DOCUMENTED']);
  const ids = new Set();
  for (const entry of refs.references) {
    assert.match(entry.id, /^[a-z0-9-]+$/);
    assert.ok(!ids.has(entry.id), 'reference IDs must be unique');
    ids.add(entry.id);
    assert.ok(statuses.has(entry.status));
    assert.ok(entry.evidenceScope.trim());
    if (entry.version) assert.match(entry.version, /^\d+\.\d+\.\d+$/);
    if (entry.sha256) assert.match(entry.sha256, /^[0-9a-f]{64}$/);
    for (const value of [entry.url, entry.evidenceUrl, ...(entry.providerDocumentation ? [entry.providerDocumentation] : [])]) {
      const url = new URL(value);
      assert.equal(url.protocol, 'https:');
      assert.equal(url.username + url.password + url.search + url.hash, '');
    }
    if (entry.kind === 'third-party-listing') assert.notEqual(entry.status, 'CANONICAL');
    if (entry.kind === 'provider-reference') {
      assert.equal(entry.status, 'PROVIDER_SOURCE_DOCUMENTED');
      assert.equal(entry.providerPublicSlugStatus, 'NOT_VERIFIED');
      assert.ok(entry.providerDocumentation);
      assert.equal(entry.url, repo + '/blob/' + refs.repositoryRevision + '/' + entry.sourcePath);
      assert.equal(entry.evidenceUrl, entry.url);
    } else {
      assert.equal(entry.providerPublicSlugStatus, undefined);
    }
    if (entry.sourcePath) {
      assert.match(entry.sourcePath, /^(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+$/);
      assert.ok(entry.sourcePath.split('/').every(part => part !== '..' && part !== '.'));
      await readFile(new URL('../' + entry.sourcePath, import.meta.url));
    }
  }
  assert.deepEqual([...ids].sort(), [
    'github-repository','github-pages-project','cloudflare-project','cloudflare-app','github-pages-app',
    'knowledge-catalog','fern-api-reference','python-sdk','python-sdk-release','javascript-sdk',
    'docker-image','openssf-project','github-sponsors','agent-plugins-directory','24-pull-requests',
    'provider-auth0','provider-aws','provider-ibm','provider-gcp','provider-microsoft',
  ].sort());
  const canonical = refs.references.find(entry => entry.id === 'github-repository');
  assert.equal(canonical.kind, 'canonical');
  assert.equal(canonical.status, 'CANONICAL');
  assert.equal(canonical.url, repo);
  assert.equal(canonical.evidenceUrl, repo);
  assert.equal(refs.references.filter(entry => entry.status === 'CANONICAL').length, 1);
  assert.equal(refs.references.filter(entry => entry.kind === 'canonical').length, 1);
  const providers = refs.references.filter(entry => entry.kind === 'provider-reference');
  assert.deepEqual(Object.fromEntries(providers.map(entry => [entry.id, entry.provider])), {
    'provider-auth0': 'Auth0', 'provider-aws': 'AWS', 'provider-ibm': 'IBM',
    'provider-gcp': 'Google Cloud', 'provider-microsoft': 'Microsoft Azure',
  });
  const dockerIgnore = await readFile(new URL('../.dockerignore', import.meta.url), 'utf8');
  assert.deepEqual(dockerIgnore.split(/\r?\n/).filter(line => /^!?\.github\//.test(line)), [
    '.github/*','!.github/FUNDING.yml','!.github/workflows/','.github/workflows/*','!.github/workflows/cloudflare-worker.yml',
  ]);
  const funding = await readFile(new URL('../.github/FUNDING.yml', import.meta.url), 'utf8');
  assert.equal(funding.trim(), 'github: GLORIFIER7');
  const catalogRef = refs.references.find(entry => entry.id === 'knowledge-catalog');
  assert.equal(catalogRef.sha256, sha(catalog));
  assert.equal(catalogRef.version, JSON.parse(catalog).version);
  const js = JSON.parse(await readFile(new URL('../sdk/javascript/package.json', import.meta.url), 'utf8'));
  assert.equal(js.repository.url, 'git+' + repo + '.git');
  assert.ok(refs.references.find(entry => entry.id === 'javascript-sdk').url.includes(js.name));
  const plugin = JSON.parse(await readFile(new URL('../plugins/glorifier-universal-interoperability/plugin.json', import.meta.url), 'utf8'));
  assert.equal(plugin.repository, repo);
  assert.ok(refs.references.find(entry => entry.id === 'agent-plugins-directory').url.endsWith('/' + plugin.name));
  const py = await readFile(new URL('../sdk/python/pyproject.toml', import.meta.url), 'utf8');
  assert.ok(py.includes('Repository = "' + repo + '"'));
  assert.ok(py.includes('name = "glorifier-neural-client"'));
  assert.ok(refs.references.find(entry => entry.id === 'python-sdk').url.includes('/glorifier-neural-client/'));
});
