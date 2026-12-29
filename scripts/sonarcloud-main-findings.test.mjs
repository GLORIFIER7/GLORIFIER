import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { evaluateAnswerAgreement } from '../src/lib/ai/answer-evidence.mjs';

const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

test('server startup explicitly handles the startServer promise', () => {
  const source = read('server.ts');
  assert.ok(source.includes('void startServer().catch((error: unknown) => {'));
});

test('Drive governance handles the effect fetch and awaits the post-export refresh', () => {
  const source = read('src/components/DriveGovernanceTab.tsx');
  assert.ok(source.includes('void fetchDriveFiles();'));
  assert.ok(source.includes('await fetchDriveFiles();'));
});

test('Gmail governance marks its effect fetch as intentionally detached', () => {
  const source = read('src/components/GmailGovernanceTab.tsx');
  assert.ok(source.includes('void fetchEmails();'));
});

test('answer comparison keeps exact text and credential redaction uses real whitespace classes', () => {
  // Guard only the specific application expressions repaired here. A repository-wide text
  // scanner cannot generally distinguish intentional literal backslashes, templates and comments.
  const orchestrator = read('src/lib/ai/orchestrator.ts');
  const redaction = read('src/lib/credential-redaction.ts');
  // Exact evidence comparison must not erase whitespace differences.
  assert.ok(orchestrator.includes('evaluateAnswerAgreement({ expectedProviderCount: providers.length, responses })'));
  const responses = ['a b', 'a  b'].map((text, index) => ({provider:['openai','meta'][index],text,completion:{status:'complete',reason:'stop'}}));
  assert.equal(evaluateAnswerAgreement({expectedProviderCount:2,responses}).agreementStatus, 'DISAGREEMENT');
  assert.equal(evaluateAnswerAgreement({expectedProviderCount:2,responses}).agreementRatio, 0);
  assert.ok(redaction.includes(String.raw`(Bearer|Basic)\s+`));
  assert.ok(!orchestrator.includes(String.raw`replace(/\\s+/g`));
  assert.ok(!redaction.includes(String.raw`Bearer\\s+`));
});

test('flagged numeric inputs use the Number static parsing methods', () => {
  const files = [
    'src/components/AiModelsCollaborationManagement.tsx',
    'src/components/AiBrokerConsole.tsx',
    'src/components/FootprintManager.tsx',
    'src/components/WithdrawModal.tsx',
  ];
  for (const path of files) {
    const source = read(path);
    const unqualified = source
      .replaceAll('Number.parseInt(', '')
      .replaceAll('Number.parseFloat(', '');
    assert.equal(unqualified.includes('parseInt('), false, path);
    assert.equal(unqualified.includes('parseFloat('), false, path);
  }
});
