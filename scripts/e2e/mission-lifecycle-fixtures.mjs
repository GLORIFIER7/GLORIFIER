// Local stand-ins for the three services a mission talks to: GitHub, the sign-in check and a model.
// Everything they say is made up here, so a run proves how GLORIFIER behaves, not what they return.
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';

const REPOSITORY = '/repos/GLORIFIER7/GLORIFIER';
export const FIXTURE_MODEL = 'fixture-model';
const DOCUMENT = 'docs/mission-e2e.md';
// Synthetic GitHub IDs must be 40 hex characters for the real route validators.
const objectId = value => createHash('sha256').update(value).digest('hex').slice(0, 40);

export async function startFixtures({ appId, appSlug }) {
  const mainSha = objectId('main');
  const mainFiles = { [DOCUMENT]: '# Mission end-to-end fixture\n\nstatus: old\n' };
  const branches = new Map();
  const pulls = [];
  const counts = { modelCalls: 0, branchCreations: 0, fileUpdates: 0, pullRequests: 0, githubReads: 0 };
  let holdBranchCreation = null;

  const file = (path, content) => ({
    type: 'file', path, name: path.split('/').at(-1), sha: objectId(content), size: Buffer.byteLength(content),
    encoding: 'base64', content: Buffer.from(content, 'utf8').toString('base64'),
  });
  const permissions = { contents: 'write', pull_requests: 'write', metadata: 'read' };

  async function github(method, path, query, body) {
    if (method === 'GET' && path === '/app') return [200, { id: appId, slug: appSlug, owner: { login: 'GLORIFIER7' }, permissions }];
    if (method === 'POST' && /^\/app\/installations\/\d+\/access_tokens$/.test(path)) {
      return [201, {
        token: ['ghs', randomBytes(18).toString('hex')].join('_'),
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        permissions,
        repositories: [{ full_name: 'GLORIFIER7/GLORIFIER' }],
      }];
    }
    if (!path.startsWith(REPOSITORY)) return [404, { message: 'Not Found' }];
    const rest = decodeURIComponent(path.slice(REPOSITORY.length));
    if (method === 'GET') counts.githubReads += 1;
    if (method === 'GET' && rest === '') return [200, { id: 1, full_name: 'GLORIFIER7/GLORIFIER', default_branch: 'main', private: false }];
    if (method === 'GET' && rest.startsWith('/git/ref/heads/')) {
      const name = rest.slice('/git/ref/heads/'.length);
      const sha = name === 'main' ? mainSha : branches.get(name)?.sha;
      return sha ? [200, { ref: `refs/heads/${name}`, object: { sha, type: 'commit' } }] : [404, { message: 'Not Found' }];
    }
    if (method === 'POST' && rest === '/git/refs') {
      const name = String(body.ref).replace('refs/heads/', '');
      if (branches.has(name)) return [422, { message: 'Reference already exists' }];
      branches.set(name, { sha: body.sha, files: { ...mainFiles } });
      counts.branchCreations += 1;
      // The branch exists from here on, although the caller may never hear about it.
      if (holdBranchCreation) await holdBranchCreation(name);
      return [201, { ref: body.ref, object: { sha: body.sha, type: 'commit' } }];
    }
    if (rest.startsWith('/contents/')) {
      const target = rest.slice('/contents/'.length);
      const ref = method === 'PUT' ? body.branch : query.get('ref') ?? 'main';
      const files = ref === 'main' ? mainFiles : branches.get(ref)?.files;
      if (!files || !(target in files)) return [404, { message: 'Not Found' }];
      if (method === 'GET') return [200, file(target, files[target])];
      if (method === 'PUT') {
        if (ref === 'main' || body.sha !== objectId(files[target])) return [409, { message: 'Conflict' }];
        files[target] = Buffer.from(body.content, 'base64').toString('utf8');
        const commit = objectId(`${ref}:${files[target]}`);
        branches.get(ref).sha = commit;
        counts.fileUpdates += 1;
        return [200, { content: file(target, files[target]), commit: { sha: commit } }];
      }
    }
    if (method === 'GET' && rest === '/pulls') {
      const head = query.get('head')?.split(':').at(-1);
      return [200, pulls.filter(pull => !head || pull.head.ref === head)];
    }
    if (method === 'POST' && rest === '/pulls') {
      const pull = {
        number: pulls.length + 1, title: body.title, body: body.body, state: 'open', draft: body.draft === true,
        html_url: `https://github.com/GLORIFIER7/GLORIFIER/pull/${pulls.length + 1}`, updated_at: new Date().toISOString(),
        head: { ref: body.head, sha: branches.get(body.head)?.sha }, base: { ref: body.base, sha: mainSha },
      };
      pulls.push(pull);
      counts.pullRequests += 1;
      return [201, pull];
    }
    if (method === 'GET' && /^\/pulls\/\d+$/.test(rest)) {
      const pull = pulls[Number(rest.split('/').at(-1)) - 1];
      return pull ? [200, pull] : [404, { message: 'Not Found' }];
    }
    return [404, { message: 'Not Found' }];
  }

  // A scripted model: it answers each of the server's four prompts in the format that prompt asks for.
  function model({ messages }) {
    const system = messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
    const user = messages.filter(message => message.role === 'user').map(message => message.content).join('\n');
    if (system.startsWith('Select at most two existing source files')) {
      return JSON.stringify({ paths: user.includes('CHANGE THE DOCUMENT') ? [DOCUMENT] : [] });
    }
    if (system.includes('Prepare a bounded repository repair')) {
      const context = JSON.parse(user.slice(user.indexOf('\n') + 1));
      const [source] = context.inspectedFiles;
      const branch = context.expectedBranch;
      return JSON.stringify({ steps: [
        { id: 'branch', dependsOn: [], capability: 'github.create_branch', objective: 'Create the mission branch.', arguments: { branch, base_ref: 'main' } },
        { id: 'read', dependsOn: ['branch'], capability: 'github.read_file', objective: 'Read the document on the branch.', arguments: { path: source.path, ref: branch } },
        { id: 'update', dependsOn: ['read'], capability: 'github.update_file', objective: 'Set the status to new.', arguments: {
          branch, path: source.path, content: source.content.replace('status: old', 'status: new'),
          message: 'docs: set the fixture status', expectedContentSha256: source.expectedContentSha256,
        } },
        { id: 'pull', dependsOn: ['update'], capability: 'github.create_pull_request', objective: 'Open the draft.', arguments: { branch, title: 'docs: set the fixture status', body: 'Fixture change.' } },
      ] });
    }
    if (system.includes('Produce a bounded plan using only the four existing read-only')) {
      return JSON.stringify({ steps: [
        { id: 'repository', dependsOn: [], capability: 'github.get_repository', objective: 'Read the repository facts.', arguments: {} },
        { id: 'document', dependsOn: ['repository'], capability: 'github.read_file', objective: 'Read the document.', arguments: { path: DOCUMENT } },
      ] });
    }
    return 'The supplied data was read. It shows the expected fields, and nothing here proves a merge or a deployment.';
  }

  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', async () => {
      const url = new URL(request.url, 'http://fixture');
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
      let answer = [404, { error: 'unknown fixture path' }];
      if (url.pathname.startsWith('/github/')) {
        answer = await github(request.method, url.pathname.slice('/github'.length), url.searchParams, body);
      } else if (url.pathname === '/v1/chat/completions') {
        counts.modelCalls += 1;
        const content = model(body);
        answer = [200, {
          id: `fixture-${counts.modelCalls}`, model: body.model,
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        }];
      } else if (url.pathname === '/api/tags') {
        answer = [200, { models: [{ name: `${FIXTURE_MODEL}:latest`, model: `${FIXTURE_MODEL}:latest` }] }];
      } else if (url.pathname.includes('identitytoolkit')) {
        // The sign-in library asks whether the user still exists; the token itself is an unsigned test token.
        answer = [200, { users: [].concat(body?.localId ?? []).map(localId => ({ localId, emailVerified: true, validSince: '0', disabled: false })) }];
      }
      response.writeHead(answer[0], { 'content-type': 'application/json' });
      response.end(JSON.stringify(answer[1]));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    host: `127.0.0.1:${server.address().port}`,
    counts,
    branches,
    pulls,
    document: DOCUMENT,
    mainFiles,
    /** Create the next branch, then never answer. Resolves with the branch name once it exists. */
    holdNextBranchCreation: () => new Promise(resolve => {
      holdBranchCreation = name => {
        holdBranchCreation = null;
        resolve(name);
        return new Promise(() => {});
      };
    }),
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }),
  };
}
