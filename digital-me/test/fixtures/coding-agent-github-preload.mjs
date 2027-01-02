import {appendFileSync, readFileSync} from 'node:fs';
import {github, ROOT} from './coding-agent-github-stub.mjs';

// STUB, loaded before publish-entry.mjs in a test: the whole publish step runs as it does in the
// workflow, but every request ends here and none leaves the machine.
const {checked, base, log, changes} = JSON.parse(readFileSync(process.env.CODING_AGENT_GITHUB_STUB, 'utf8'));
const {api} = github({candidate: checked, base}, changes);
const scope = {contents: 'write', pull_requests: 'write'};
globalThis.fetch = async (url, {method, headers, body}) => {
  const path = `${url.pathname}${url.search}`, sent = body && JSON.parse(body);
  appendFileSync(log, `${JSON.stringify({method, path, scoped: headers.Authorization === 'Bearer scoped-for-one-repository', sent})}\n`);
  if (url.origin !== 'https://api.github.com') throw Error('another address');
  if (path === `${ROOT}/installation`) return Response.json({id: 1, app_id: 5876036, account: {login: 'GLORIFIER7'}, repository_selection: 'selected', permissions: scope});
  if (path === '/app/installations/1/access_tokens') return Response.json({token: 'scoped-for-one-repository', repository_selection: 'selected', repositories: [{full_name: 'GLORIFIER7/GLORIFIER'}], permissions: scope});
  if (path === '/installation/token') return new Response(null, {status: 204});
  return Response.json(await api(path, method, sent));
};
