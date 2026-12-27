// Synthetic fixtures only. No stdin from operators, no public service and no production grants.
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { createOfflineSteering } from '../src/lib/ai/gcef-offline-steering.ts';

const mode = process.argv[2] ?? '--mock-page';
assert.ok(['--mock-page', '--chromium'].includes(mode));
const worker = String.raw`
import json, os, sys
from contextlib import ExitStack
from unittest.mock import MagicMock
from active_view import ActiveView
from browser_view import configure_context
from steered_view import SteeredView

with ExitStack() as stack:
    if sys.argv[1] == '--chromium':
        if os.geteuid() == 0:
            raise SystemExit('UNPRIVILEGED_USER_REQUIRED')
        from playwright.sync_api import sync_playwright
        p = stack.enter_context(sync_playwright())
        browser = p.chromium.launch(headless=True, chromium_sandbox=True,
                                    executable_path='/usr/bin/chromium', timeout=10000)
        stack.callback(browser.close)
        context = configure_context(browser)
        stack.callback(context.close)
    else:
        context = MagicMock()
        context.new_page.return_value.evaluate.side_effect = [None, True, None, True, True, True]
    view = stack.enter_context(ActiveView(context, {'title':'Offline test', 'text':'Fixture\n'*120}))
    adapter = SteeredView(view)
    print('ready')
    for line in sys.stdin:
        frame, step = json.loads(line)
        print(json.dumps(adapter.apply(frame, step)))
`;

// This disposable Linux smoke uses the system interpreter, not a PATH-selected
// executable or user-site Python packages. Do not forward host credentials.
const child = spawn('/usr/bin/python3', ['-B', '-u', '-E', '-s', '-c', worker, mode], {
  cwd: new URL('../agents/gcef/', import.meta.url), stdio: ['pipe', 'pipe', 'inherit'],
  env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
});
const exited = once(child, 'close');
const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
const deadline = setTimeout(() => child.kill('SIGKILL'), 25000);
const claims = new Set();
let current = 0;
try {
  assert.equal((await output.next()).value, 'ready', 'worker unavailable');
  const binding = { principal: 'fixture', missionId: 'test', sessionId: 'test', viewId: 'demo' };
  const session = createOfflineSteering(binding, {
    now: () => 1000,
    resolveSessionPrincipal: async () => 'fixture',
    resolveGrant: async ({ tool, target }) => ({
      principal: 'fixture', missionId: 'test', target, tool,
      grantId: 'synthetic', expiresAt: '1970-01-01T00:00:10.000Z', revoked: false,
      evidence: 'VERIFIED', zeroCost: true, humanApproved: true,
    }),
    async claimCall(id) {
      if (claims.has(id)) return false;
      claims.add(id);
      return true;
    },
    consumeQuota: async () => true,
  }, {
    revision: () => current,
    async apply(revision, step, signal) {
      signal.throwIfAborted();
      const abort = () => child.kill();
      signal.addEventListener('abort', abort, { once: true });
      try {
        child.stdin.write(JSON.stringify([revision, step]) + '\n');
        const result = JSON.parse((await output.next()).value);
        current = result.revision;
        return result;
      } finally {
        signal.removeEventListener('abort', abort);
      }
    },
  });
  console.log('Synthetic GEAS stores and GCEF', mode);
  for (const [index, command] of ['scroll to bottom', 'scroll to top', 'mark for review'].entries()) {
    const receipt = await session.propose('c' + index, command, current);
    assert.equal(receipt.status, 'completed');
    assert.equal(receipt.reconciliationRequired, false);
    assert.equal(current, index + 1);
    console.log(receipt.tool, receipt.status, 'revision', current);
  }
  assert.equal(await session.propose('stale', 'scroll to top', 1), 'stale-view');
  session.stop();
  assert.equal(await session.propose('late', 'scroll to bottom', current), 'stopped');
  assert.equal(claims.size, 3);
  child.stdin.end();
  assert.deepEqual(await exited, [0, null]);
  console.log('Stale and post-stop requests blocked. No external target.');
} finally {
  clearTimeout(deadline);
  if (child.exitCode === null) child.kill();
}
