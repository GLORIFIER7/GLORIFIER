/** The owner's command on the owner's own issue, as GitHub Actions hands it over. */
export const REPO = 'GLORIFIER7/GLORIFIER', SHA = 'a'.repeat(40), owner = {id: 32674233, type: 'User', login: 'GLORIFIER7'};
export const env = {GITHUB_REPOSITORY: REPO, GITHUB_EVENT_NAME: 'issue_comment', GITHUB_REF: 'refs/heads/main', GITHUB_ACTOR_ID: '32674233', GITHUB_TRIGGERING_ACTOR: 'GLORIFIER7', GITHUB_SHA: SHA};
export const event = (changes = {}, comment = '/glorifier fix') => ({
  action: 'created', repository: {full_name: REPO}, sender: owner, comment: {id: 77, user: owner, body: comment},
  issue: {number: 1700, state: 'open', user: owner, title: 'Count the last page', body: 'pageCount(11, 5) gives 2.\r\n\r\nIt must give 3.', ...changes},
});
export const now = () => Date.UTC(2027, 0, 2, 6);
