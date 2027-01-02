import {createHash} from 'node:crypto';
import {reviewChange} from './policy.mjs';
import {describeChange, plainTitle} from './report.mjs';

// Turns a checked candidate into one signed draft pull request, through the existing Digital Me
// app. It runs in a job of its own, after an independent approval, on a clean checkout. The
// candidate is data: it is compared, never executed. There is no call here to approve or merge.
const REPOSITORY = 'GLORIFIER7/GLORIFIER', ROOT = `/repos/${REPOSITORY}`, BOT = 'glorifier-digital-me[bot]';
const sha256 = value => createHash('sha256').update(value).digest('hex');
const isCommit = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const statusOf = (before, after) => after === null ? 'removed' : before === null ? 'added' : 'modified';
/** GitHub shows a moved file as one entry. Here it is what it is made of: one file gone and one new. */
const filesOf = commit => (commit.files ?? []).flatMap(({filename, previous_filename: from, status}) => status === 'renamed' ? [{filename: from, status: 'removed'}, {filename, status: 'added'}] : [{filename, status}]);
function need(condition, message) { if (!condition) throw Error(message); }

export async function publishCandidate({api, job, result, candidate, expected, workspace}) {
  const {base} = workspace;
  need(candidate?.schema === 'glorifier.coding-candidate/v1' && Array.isArray(candidate.files), 'This is not a candidate.');
  workspace.apply(candidate);
  need(candidate.sha256 === expected && workspace.candidate().sha256 === expected, 'This is not the checked change.');
  const change = workspace.changes(), review = reviewChange({files: change.files, diffText: change.diff});
  need(review.allowed, `The change is not allowed (${review.reason}).`);

  const branch = `digital-me/code-${sha256(`${job.id}\n${expected}`).slice(0, 20)}`, ref = `refs/heads/${branch}`;
  const title = plainTitle(result.title);
  const exactCommit = async head => {
    need(isCommit(head) && head !== base, 'GitHub did not return a new commit.');
    const commit = await api(`${ROOT}/commits/${head}`), files = filesOf(commit ?? {});
    need(commit?.sha === head && commit.commit?.verification?.verified === true && commit.commit.verification.reason === 'valid' && commit.author?.login === BOT &&
      commit.parents?.length === 1 && commit.parents[0].sha === base && files.length === candidate.files.length &&
      candidate.files.every(({path, before, after}) => files.some(file => file.filename === path && file.status === statusOf(before, after))),
    'The commit on GitHub is not the checked change, signed by the app.');
    for (const {path, after} of candidate.files.filter(file => file.after !== null)) {
      const file = await api(`${ROOT}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${head}`);
      need(file?.type === 'file' && file.path === path && file.encoding === 'base64' && sha256(Buffer.from(file.content, 'base64')) === after, `${path} on GitHub is not the checked file.`);
    }
  };
  const exactPull = (pull, head) => need(Number.isSafeInteger(pull?.number) && pull.state === 'open' && pull.draft === true && pull.user?.login === BOT &&
    pull.base?.ref === 'main' && pull.base.repo?.full_name === REPOSITORY && pull.head?.ref === branch && pull.head.sha === head && pull.head.repo?.full_name === REPOSITORY,
  'The pull request on GitHub is not the expected open draft.');

  // An earlier try of this same job may have been cut off. Go on from what GitHub already holds.
  const pulls = await api(`${ROOT}/pulls?state=all&head=${encodeURIComponent(`GLORIFIER7:${branch}`)}&per_page=2`);
  const refs = await api(`${ROOT}/git/matching-refs/heads/${branch}`);
  need(Array.isArray(pulls) && pulls.length <= 1 && Array.isArray(refs), 'The state on GitHub is not clear.');
  let head = refs.find(entry => entry?.ref === ref)?.object?.sha;
  need(head !== undefined || pulls.length === 0, 'The branch of an earlier pull request is gone.');
  if (head === undefined) {
    const created = await api(`${ROOT}/git/refs`, 'POST', {ref, sha: base});
    need(created?.ref === ref && created.object?.sha === base, 'The branch was not created as asked.');
    head = base;
  }
  if (head === base) {
    const answer = await api('/graphql', 'POST', {
      query: 'mutation($input:CreateCommitOnBranchInput!){createCommitOnBranch(input:$input){commit{oid}}}',
      variables: {input: {
        branch: {repositoryNameWithOwner: REPOSITORY, branchName: branch}, expectedHeadOid: base,
        message: {headline: title, body: `Made by GLORIFIER's coding agent with ${result.model}.\nMission: ${job.id}\nDigest: ${expected}`},
        fileChanges: {
          additions: candidate.files.filter(file => file.after !== null).map(({path, contents}) => ({path, contents})),
          deletions: candidate.files.filter(file => file.after === null).map(({path}) => ({path})),
        },
      }},
    });
    head = answer?.data?.createCommitOnBranch?.commit?.oid;
  }
  await exactCommit(head);
  const pull = pulls[0] ?? await api(`${ROOT}/pulls`, 'POST', {title, head: branch, base: 'main', draft: true, body: describeChange({job, result, candidate})});
  exactPull(pull, head);
  return {number: pull.number, head, url: pull.html_url, branch};
}
