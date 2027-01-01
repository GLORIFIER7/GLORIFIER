import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  assessBrandingProvider,
  buildTokenBrandingInspection,
  validateTokenBrandingRecord,
  summarizeProviderAssessments,
  type ProviderAssessment,
  type BrandingProvider,
  type TokenBrandingRecord
} from './token-branding-bridge';
import { TOKEN_BRANDING_RECORDS } from './token-branding-records';
import { GLORIFIER_OFFICIAL_BRAND_ASSET } from './brand-assets';

const validToken: TokenBrandingRecord = {
  assetId: 'glr',
  network: 'Ethereum Mainnet',
  chainId: 1,
  standard: 'ERC-20',
  contractOrMint: '0x9db6f9afe2f4ada50060d32d7c7c0bebbccf89eb',
  tokenSymbol: 'GLR',
  evidenceStatus: 'VERIFIED',
  logo: {
    uri: 'ipfs://bafybeige7flx4sbd4nbw5vlwgqdvbcethz3tucu6r3ij47vfrl6l34g6vrq',
    sha256: '042d37e662566528167d0a1024fafbb900d8ba06faa1bfb358ecd8d6a78d8549',
    integrityStatus: 'VERIFIED'
  }
};

const freeManualProvider: BrandingProvider = {
  id: 'etherscan',
  name: 'Etherscan',
  mode: 'manual',
  requirements: ['owner verification', 'verified source', 'provider-specific image'],
  feeStatus: 'FREE',
  enabled: true
};

test('default token branding registry never claims live chain verification', () => {
  assert.equal(TOKEN_BRANDING_RECORDS.length, 4);
  assert.ok(TOKEN_BRANDING_RECORDS.every((token) => token.evidenceStatus === 'NOT_VERIFIED'));
  assert.ok(TOKEN_BRANDING_RECORDS.every((token) => token.logo.integrityStatus === 'VERIFIED'));
});

test('all four GLR artwork records preserve the official ERC-721 image bytes', () => {
  const official = GLORIFIER_OFFICIAL_BRAND_ASSET;
  const observation = JSON.parse(readFileSync(new URL('../../nft/metadata/ethereum-mainnet-token-001-observation.json', import.meta.url), 'utf8'));
  const image = readFileSync(new URL('../../public/glorifier-services-official-logo-001.png', import.meta.url));
  const digest = createHash('sha256').update(image).digest('hex');
  assert.equal(official.canonicalImageUri, observation.published_metadata.image);
  assert.equal(digest, official.sourceSha256);
  assert.equal(digest, observation.image_integrity.digest_sha256);
  for (const token of TOKEN_BRANDING_RECORDS) {
    assert.deepEqual(token.logo, { uri: official.canonicalImageUri, sha256: digest, integrityStatus: 'VERIFIED' });
    assert.deepEqual(validateTokenBrandingRecord(token), []);
    assert.equal(assessBrandingProvider(token, freeManualProvider).publicationStatus, 'NOT_SUBMITTED');
  }
});

test('Solana supplemental metadata uses the same pinned PNG without changing on-chain authority', () => {
  const metadata = JSON.parse(readFileSync(new URL('../../solana/token.json', import.meta.url), 'utf8'));
  const identity = JSON.parse(readFileSync(new URL('../../solana/canonical-mainnet-identity.json', import.meta.url), 'utf8'));
  assert.equal(metadata.image, identity.image_uri);
  assert.match(metadata.image, /^https:\/\/raw\.githubusercontent\.com\/GLORIFIER7\/GLORIFIER\/[0-9a-f]{40}\/public\/glorifier-services-official-logo-001\.png$/);
  assert.deepEqual(metadata.properties.files, [{ uri: metadata.image, type: 'image/png' }]);
  assert.equal(metadata.mint, TOKEN_BRANDING_RECORDS.find(token => token.assetId === 'glr-solana-mainnet')?.contractOrMint);
  assert.match(identity.on_chain_metadata_uri, /d0d5c16fc4a74099c125c8aac594352d53675177\/solana\/token\.json$/);
  assert.equal(identity.metadata_pointer_authority_status, 'DISABLED_OR_ABSENT_ON_CHAIN');
  assert.equal(identity.metadata_update_authority_status, 'DISABLED_OR_ABSENT_ON_CHAIN');
});

const dashboard = readFileSync(new URL('../components/TokenBrandingBridgeDashboard.tsx', import.meta.url), 'utf8');

test('dashboard logo preview loads under every base path the app is built for', () => {
  // vite.config.ts builds for / (Railway, Cloudflare), /GLORIFIER/ (GitHub Pages) and ./ (Android).
  assert.match(dashboard, /const OFFICIAL_LOGO_PREVIEW = `\$\{import\.meta\.env\.BASE_URL\}\$\{GLORIFIER_OFFICIAL_BRAND_ASSET\.appAssetPath\}`;/);
  assert.match(dashboard, /src=\{OFFICIAL_LOGO_PREVIEW\}/);
  assert.doesNotMatch(dashboard, /webImageUrl/);
  assert.doesNotMatch(GLORIFIER_OFFICIAL_BRAND_ASSET.appAssetPath, /^\//);
});

test('dashboard says the logo preview is unavailable only after the image fails', () => {
  assert.match(dashboard, /onError=\{\(\) => setPreviewFailed\(true\)\}/);
  assert.match(dashboard, /\{previewFailed \? \(\s*<span[^>]*>Preview unavailable<\/span>\s*\) : \(\s*<img/);
  // The old message was read to screen readers even when the image had loaded.
  assert.doesNotMatch(dashboard, /sr-only">[^<]*unavailable/);
});

test('dashboard shows verified logo integrity in the verified color, and its caveat in readable text', () => {
  assert.match(dashboard, /\$\{statusClass\(token\.logo\.integrityStatus\)\}`\}>Logo integrity:/);
  // text-slate-500 is 4.17:1 on this card, below the 4.5:1 that small text needs.
  assert.match(dashboard, /text-slate-400">The unchanged repository PNG matches[^<]*Explorer publication is not verified\./);
});

test('accepts a valid EVM token and verified logo reference', () => {
  assert.deepEqual(validateTokenBrandingRecord(validToken), []);
});

test('rejects malformed addresses and unverified logo hashes', () => {
  const invalid = {
    ...validToken,
    contractOrMint: 'not-an-address',
    logo: { ...validToken.logo, sha256: 'bad', integrityStatus: 'PENDING' as const }
  };
  assert.ok(validateTokenBrandingRecord(invalid).some((item) => item.includes('invalid EVM')));
  assert.ok(validateTokenBrandingRecord(invalid).some((item) => item.includes('64 hexadecimal')));
});

test('does not mark a manual provider as published or automatically submit', () => {
  const result = assessBrandingProvider(validToken, freeManualProvider);
  assert.equal(result.status, 'MANUAL_ACTION_REQUIRED');
  assert.equal(result.publicationStatus, 'NOT_SUBMITTED');
});

test('blocks publication readiness when evidence or image integrity is incomplete', () => {
  const token = {
    ...validToken,
    evidenceStatus: 'PARTIALLY_VERIFIED' as const,
    logo: { ...validToken.logo, integrityStatus: 'PENDING' as const }
  };
  const result = assessBrandingProvider(token, freeManualProvider);
  assert.equal(result.status, 'BLOCKED');
  assert.ok(result.blockers.some((item) => item.includes('token evidence status')));
  assert.ok(result.blockers.some((item) => item.includes('byte integrity')));
});

test('inspection is explicitly read-only and reports zero published logos', () => {
  const result = buildTokenBrandingInspection([validToken], [freeManualProvider]);
  assert.equal(result.mode, 'READ_ONLY_INSPECTION');
  assert.equal(result.publicationClaim, false);
  assert.equal(result.summary.publishedCount, 0);
});

test('rejects unsupported chain and token-standard combinations', () => {
  const invalid = { ...validToken, chainId: 56, network: 'Ethereum Mainnet' };
  assert.ok(validateTokenBrandingRecord(invalid).some((item) => item.includes('chain ID')));
});

test('rejects HTTPS logo URLs without a hostname', () => {
  const invalid = { ...validToken, logo: { ...validToken.logo, uri: 'https://' } };
  assert.ok(validateTokenBrandingRecord(invalid).some((item) => item.includes('valid HTTPS URL')));
});

test('rejects malformed IPFS content identifiers', () => {
  const invalid = { ...validToken, logo: { ...validToken.logo, uri: 'ipfs://not-a-cid' } };
  assert.ok(validateTokenBrandingRecord(invalid).some((item) => item.includes('valid IPFS CID')));
});


const validSolanaToken: TokenBrandingRecord = {
  ...validToken,
  assetId: 'glr-solana-mainnet',
  network: 'Solana Mainnet Beta',
  chainId: 'solana:mainnet-beta',
  standard: 'Token-2022',
  contractOrMint: '7Mqd7dSqbE4pgQvozYdCQ1EMABj2ecTrUxLTHceBvkv9'
};

test('accepts the canonical Solana Mainnet Beta Token-2022 identity', () => {
  assert.deepEqual(validateTokenBrandingRecord(validSolanaToken), []);
});

test('rejects Solana Devnet from production branding inspection', () => {
  const devnet = {
    ...validSolanaToken,
    network: 'Solana Devnet',
    chainId: 'solana:devnet'
  };
  assert.ok(validateTokenBrandingRecord(devnet).some((item) => /devnet|unsupported production network|unsupported Solana cluster/i.test(item)));
});

test('rejects non-canonical token standards for BNB and Solana deployments', () => {
  const bnbWithErc20 = {
    ...validToken,
    network: 'BNB Smart Chain',
    chainId: 56,
    standard: 'ERC-20',
    contractOrMint: '0x5e0B0A449232FDA7cA6Ea3419A50873b08F64804'
  };
  const solanaWithSpl = { ...validSolanaToken, standard: 'SPL Token' };
  assert.ok(validateTokenBrandingRecord(bnbWithErc20).some((item) => /BEP-20/.test(item)));
  assert.ok(validateTokenBrandingRecord(solanaWithSpl).some((item) => /Token-2022/.test(item)));
});

test('rejects Solana mint strings that do not decode to exactly 32 bytes', () => {
  const invalid = { ...validSolanaToken, contractOrMint: 'z'.repeat(32) };
  assert.ok(validateTokenBrandingRecord(invalid).some((item) => /32-byte/.test(item)));
});

test('rejects a bare IPFS scheme without a content identifier', () => {
  const invalid = { ...validToken, logo: { ...validToken.logo, uri: 'ipfs://' } };
  assert.ok(validateTokenBrandingRecord(invalid).some((item) => /IPFS CID/.test(item)));
});

test('provider requirements require human confirmation instead of READY_FOR_REVIEW', () => {
  const apiProvider: BrandingProvider = {
    ...freeManualProvider,
    mode: 'api',
    requirements: ['owner verification'],
    feeStatus: 'FREE'
  };
  const result = assessBrandingProvider(validToken, apiProvider);
  assert.equal(result.status, 'MANUAL_ACTION_REQUIRED');
  assert.ok(result.blockers.some((item) => item.includes('owner verification')));
});

test('NOT_CONFIGURED results contain only provider-configuration blockers', () => {
  const invalidToken = { ...validToken, contractOrMint: 'invalid' };
  const disabledProvider = { ...freeManualProvider, enabled: false };
  const result = assessBrandingProvider(invalidToken, disabledProvider);
  assert.equal(result.status, 'NOT_CONFIGURED');
  assert.deepEqual(result.blockers, ['provider adapter is not enabled']);
});

test('inspection computes token validation once and shares the result across providers', () => {
  let tokenSymbolReads = 0;
  const observedToken = new Proxy(validToken, {
    get(target, property, receiver) {
      if (property === 'tokenSymbol') tokenSymbolReads += 1;
      return Reflect.get(target, property, receiver);
    }
  });
  buildTokenBrandingInspection([observedToken], [
    freeManualProvider,
    { ...freeManualProvider, id: 'second', name: 'Second provider' }
  ]);
  assert.equal(tokenSymbolReads, 1);
});

test('provider summaries aggregate worst-case status and retain per-token evidence', () => {
  const ready: ProviderAssessment = {
    providerId: 'example',
    providerName: 'Example',
    mode: 'api',
    status: 'READY_FOR_REVIEW',
    blockers: [],
    publicationStatus: 'NOT_SUBMITTED'
  };
  const blocked: ProviderAssessment = {
    ...ready,
    status: 'BLOCKED',
    blockers: ['token evidence is not verified']
  };
  const summaries = summarizeProviderAssessments([
    { assetId: 'glr-eth', network: 'Ethereum Mainnet', providers: [ready] },
    { assetId: 'glr-base', network: 'Base Mainnet', providers: [blocked] }
  ]);
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].status, 'BLOCKED');
  assert.equal(summaries[0].tokenCount, 2);
  assert.deepEqual(
    summaries[0].tokenAssessments.map((item) => item.status),
    ['READY_FOR_REVIEW', 'BLOCKED']
  );
});


test('reports a missing chain ID once without a redundant expected-chain diagnostic', () => {
  const missingChainId = { ...validToken, chainId: '' };
  const errors = validateTokenBrandingRecord(missingChainId);
  assert.deepEqual(
    errors.filter((item) => /chain ?id/i.test(item)),
    ['chainId is required']
  );
});

test('brand monitoring starts unverified and links to the real workflow without posting an empty scan', async () => {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { BrandWebMonitoring } = await import('../components/BrandWebMonitoring');
  const html = renderToStaticMarkup(createElement(BrandWebMonitoring));
  assert.match(dashboard, /<BrandWebMonitoring\s*\/>/);
  assert.match(html, /Load monitoring records/);
  assert.match(html, /actions\/workflows\/brand-web-monitor\.yml/);
  assert.doesNotMatch(html, /24\/7 WATCH|Run scan|No observations yet/);
});

test('only complete and valid responses can establish brand monitoring counts', async () => {
  const { loadBrandRecords } = await import('../components/BrandWebMonitoring');
  const records = {
    terms: [{ id: 'one', term: 'GLR', status: 'monitored' }, { id: 'old', term: 'Old', status: 'archived' }],
    observations: [{ id: 'match', matched_text: 'GLR', source_name: 'Public',
      source_url: 'javascript:invalid', observedAt: '2026-12-30T12:00:00Z', classification: 'needs_review', confidence: 0.7 }],
    alerts: [{ action_status: 'pending' }, { action_status: 'closed' }],
  };
  const fetcher = (overrides = {}) => (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.method ?? 'GET', 'GET');
    const path = String(input).split('/').pop() as keyof typeof records;
    const data = { ...records, ...overrides }[path];
    return Promise.resolve(data instanceof Response ? data : Response.json(data));
  };
  const loaded = await loadBrandRecords(fetcher());
  assert.deepEqual(loaded.terms, ['GLR']);
  const term = 'x'.repeat(254);
  const atLimit = await loadBrandRecords(fetcher({ terms: [{ ...records.terms[0], term }] }));
  assert.deepEqual(atLimit.terms, [term]);
  assert.equal(loaded.openAlerts, 1);
  assert.equal(loaded.observations[0].url, null);
  for (const invalid of [
    { terms: new Response('', { status: 503 }) }, { terms: {} },
    { terms: [{ id: 'one', term: 'invalid"phrase', status: 'monitored' }] },
    { terms: [{ ...records.terms[0], term: `${term}x` }] },
    { terms: [{ id: ' ', term: 'valid phrase', status: 'monitored' }] },
    { observations: [null] }, { alerts: [{ action_status: 1 }] },
  ]) {
    await assert.rejects(loadBrandRecords(fetcher(invalid)));
  }
});

test('a third-party repository claiming official brand affiliation is a review-only alert candidate', async () => {
  const { classifyBrandMatch } = await import('./brand-monitor');
  const classify = (url: string, context: string) => classifyBrandMatch('GLORIFIER', 'GLORIFIER', url, context);
  assert.equal(classify('https://github.com/example/project', 'example/project Official GLORIFIER'), 'possible_confusion_or_infringement');
  assert.equal(classify('https://github.com/GLORIFIER7/GLORIFIER', 'GLORIFIER7/GLORIFIER Official GLORIFIER'), 'needs_review');
  assert.equal(classify('https://github.com/example/project', 'example/project Not official GLORIFIER'), 'needs_review');
  assert.equal(classify('https://github.com/example/project', 'example/project Official GLORIFIERX'), 'needs_review');
  assert.equal(classify('https://github.com/example/project/issues/1', 'example/project Official GLORIFIER'), 'needs_review');
  assert.equal(classify('https://github.com.evil.invalid/example/project', 'example/project Official GLORIFIER'), 'needs_review');
});
