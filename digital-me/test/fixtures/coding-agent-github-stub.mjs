const REPO = 'GLORIFIER7/GLORIFIER', BOT = 'glorifier-digital-me[bot]';
export const ROOT = `/repos/${REPO}`, HEAD = 'c'.repeat(40);

/**
 * STUB, not GitHub: answers the few calls of the publisher and keeps a list of them. `changes`
 * makes an answer wrong. It shows what the publisher asks for and refuses, not what GitHub does.
 */
export function github({candidate, base}, changes = {}) {
  const calls = [], branches = new Map(changes.branches ?? []), pulls = [...(changes.pulls ?? [])];
  const commit = () => ({sha: HEAD, author: {login: BOT}, parents: [{sha: base}], commit: {verification: {verified: true, reason: 'valid'}},
    files: candidate.files.map(({path, before, after}) => ({filename: path, status: after === null ? 'removed' : before === null ? 'added' : 'modified'})), ...changes.commit});
  function answer(path, method, body) {
    calls.push({path, method, body});
    if (path.startsWith(`${ROOT}/pulls?`)) return pulls;
    if (path.startsWith(`${ROOT}/git/matching-refs/heads/`)) return [...branches].map(([ref, sha]) => ({ref, object: {sha}}));
    if (path === `${ROOT}/git/refs`) { branches.set(body.ref, body.sha); return {ref: body.ref, object: {sha: body.sha}}; }
    if (path === '/graphql') return {data: {createCommitOnBranch: {commit: {oid: HEAD}}}};
    if (path === `${ROOT}/commits/${HEAD}`) return commit();
    if (path.startsWith(`${ROOT}/contents/`) && path.endsWith(`?ref=${HEAD}`)) {
      const name = path.slice(`${ROOT}/contents/`.length).split('?')[0];
      return {type: 'file', path: name, encoding: 'base64', content: changes.readBack ?? candidate.files.find(file => file.path === name).contents};
    }
    if (path === `${ROOT}/pulls` && method === 'POST') {
      if (changes.cutOff) throw Error('the connection broke off');
      const pull = {number: 1701, state: 'open', draft: true, user: {login: BOT}, html_url: 'https://github.com/GLORIFIER7/GLORIFIER/pull/1701', base: {ref: 'main', repo: {full_name: REPO}}, head: {ref: body.head, sha: HEAD, repo: {full_name: REPO}}, ...changes.pull};
      pulls.push(pull);
      return pull;
    }
    throw Error(`unexpected ${method} ${path}`);
  }
  const api = (path, method = 'GET', body = undefined) => Promise.resolve().then(() => answer(path, method, body));
  return {api, calls};
}
