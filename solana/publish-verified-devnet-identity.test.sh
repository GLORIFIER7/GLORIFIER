#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if grep -Fq 'git push --force-with-lease' "$ROOT/solana/publish-verified-devnet-identity.sh" || grep -Fq 'git push --force' "$ROOT/solana/publish-verified-devnet-identity.sh"; then
  echo "Publisher must never force-push an automation branch." >&2
  exit 1
fi
if ! grep -Fq 'git merge-base --is-ancestor "${REMOTE_BRANCH_SHA}" HEAD' "$ROOT/solana/publish-verified-devnet-identity.sh"; then
  echo "Publisher must require a fast-forward-only update for an existing branch." >&2
  exit 1
fi
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/solana"
cat > "$TMP/solana/reconciliation-evidence.json" <<'JSON'
{
  "status":"VERIFIED_ON_CHAIN","mode":"RECONCILIATION_READ_ONLY","network":"solana-devnet",
  "programId":"TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb","name":"GLORIFIER","symbol":"GLR",
  "decimals":9,"totalSupply":"1000000000","mint":"8W7eSf3hPyRMFJGKbCvwb9QMq6uok6rxSnRZqofeqnyd",
  "mintAuthority":null,"freezeAuthority":null,"metadataUri":"https://raw.githubusercontent.com/GLORIFIER7/GLORIFIER/main/solana/token.json",
  "metadataUriInDisplay":true,"commitment":"finalized","finalized":true,"deploymentProvenanceVerified":true,
  "transactionSemanticsVerified":false,"metadataPointerAuthority":null,"metadataUpdateAuthority":null,
  "metadataPointerAddress":"8W7eSf3hPyRMFJGKbCvwb9QMq6uok6rxSnRZqofeqnyd","metadataMint":"8W7eSf3hPyRMFJGKbCvwb9QMq6uok6rxSnRZqofeqnyd",
  "offChainMetadataSha256":"c023ca9f3a5c1b224205551c5158132210d3c47201f17976fb88674c52dd5f25"
}
JSON
if (cd "$TMP" && GITHUB_ACTIONS=true GH_TOKEN=not-a-real-token bash "$ROOT/solana/publish-verified-devnet-identity.sh") >/dev/null 2>&1; then
  echo "publisher incorrectly accepted incomplete transaction semantics" >&2
  exit 1
fi
echo "Publisher correctly rejects incomplete transaction semantics."

# The rest runs the real publisher on this checkout's own record, against a local origin and a fake gh.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
BRANCH=automation/glorifier-solana-devnet-verified
mkdir "$TMP/bin"
cat > "$TMP/bin/gh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "$GH_CALLS"
case "$*" in
  "pr list "*"--state open"*) cat "$GH_CALLS.open" ;;
  "pr list "*"--state all"*) cat "$GH_CALLS.history" ;;
  "pr create "*" --draft "*) echo "$6" > "$GH_CALLS.branch"; echo 'https://example.invalid/test/test/pull/1000' ;;
  "pr view "*)
    branch="$(cat "$GH_CALLS.branch")"
    head="$(git ls-remote --heads origin "refs/heads/$branch" | cut -f1)"
    if [[ -e "$GH_CALLS.moved" ]]; then head=wrong; fi
    jq -n --arg ref "$branch" --arg head "$head" '
      {state:"OPEN",baseRefName:"main",headRefName:$ref,headRefOid:$head,isCrossRepository:false,isDraft:true}' ;;
  "api repos/test/test/git/trees --input -")
    payload="$(cat)"
    export GIT_INDEX_FILE="$GH_CALLS.index"
    git read-tree "$(jq -er .base_tree <<< "$payload")"
    while read -r file; do
      path="$(jq -er .path <<< "$file")"
      blob="$(jq -jr .content <<< "$file" | git hash-object -w --stdin)"
      git update-index --add --cacheinfo "100644,$blob,$path"
    done < <(jq -c '.tree[]' <<< "$payload")
    jq -n --arg sha "$(git write-tree)" '{sha:$sha}' ;;
  "api repos/test/test/git/commits -f message="*)
    [[ "$6" == tree=* && "$8" == "parents[]="* && "$#" == 8 ]]
    oid="$(git commit-tree "${6#tree=}" -p "${8#*=}" -m "${4#message=}")"
    jq -n --arg sha "$oid" '{sha:$sha}' ;;
  "api repos/test/test/git/commits/"*)
    sha="${2##*/}"
    # Test doubles only. Actual signature evidence comes from GitHub.
    reason=valid
    if [[ -e "$GH_CALLS.unsigned" && "$sha" != "$(git rev-parse HEAD)" ]]; then reason=unsigned; fi
    jq -n --arg sha "$sha" --arg tree "$(git rev-parse "$sha^{tree}")" \
      --arg parent "$(git show -s --format=%P "$sha")" --arg reason "$reason" '
      {sha:$sha, tree:{sha:$tree}, parents:[{sha:$parent}], verification:{verified:($reason=="valid"),reason:$reason}}' ;;
  "api -X POST repos/test/test/git/refs -f ref=refs/heads/automation/"*)
    git push -q origin "${8#sha=}:${6#ref=}" ;;
  "api -X PATCH repos/test/test/git/refs/heads/automation/"*)
    [[ "$8" == "force=false" ]]
    git push -q origin "${6#sha=}:${4#repos/test/test/git/}" ;;
  *) exit 1 ;;
esac
SH
chmod +x "$TMP/bin/gh"

# new_case <name>: a repository whose main holds the committed Solana record.
new_case() {
  CASE="$TMP/$1"
  echo '[]' > "$CASE.gh.open"
  echo '[]' > "$CASE.gh.history"
  git init -q --bare "$CASE.origin"
  git init -q -b main "$CASE"
  cp -R "$ROOT/solana" "$CASE/solana"
  git -C "$CASE" config user.name test && git -C "$CASE" config user.email test@example.invalid
  git -C "$CASE" remote add origin "$CASE.origin"
}
commit_main() { git -C "$CASE" add -A && git -C "$CASE" commit -qm main && git -C "$CASE" push -q origin main; }
# A branch left over from an earlier publication that was squash-merged, so main does not contain it.
leave_old_branch() {
  git -C "$CASE" checkout -q --orphan old && git -C "$CASE" commit -qm old
  git -C "$CASE" push -q origin "old:refs/heads/$BRANCH" && git -C "$CASE" checkout -q main
}
publish() {
  : > "$CASE.gh"
  (cd "$CASE" && PATH="$TMP/bin:$PATH" GH_CALLS="$CASE.gh" GITHUB_ACTIONS=true GH_TOKEN=not-a-real-token \
    GITHUB_RUN_ID=999 GITHUB_SERVER_URL=https://example.invalid GITHUB_REPOSITORY=test/test GITHUB_OUTPUT="$CASE.output" \
    bash solana/publish-verified-devnet-identity.sh) > "$CASE.log" 2>&1
}
fail() { echo "$1" >&2; cat "$CASE.log" >&2; exit 1; }
remote_branch() { git -C "$CASE.origin" rev-parse -q --verify "refs/heads/$BRANCH" || true; }

new_case same-facts && commit_main && leave_old_branch
before="$(remote_branch)"
publish || fail "a rerun with the same verified facts must succeed"
[[ "$(remote_branch)" == "$before" ]] || fail "a rerun with the same facts must not push"
if grep -Fq 'pr create' "$CASE.gh"; then fail "a rerun with the same facts must not open a pull request"; fi
grep -Fxq 'PUBLICATION_STATUS=ALREADY_PUBLISHED' "$CASE.output" || fail "the outcome must be recorded"
echo "Publisher leaves main alone when it already records the same facts."

change_a_fact() {
  jq '.total_minted_base_units = "1"' "$CASE/solana/canonical-devnet-identity.json" > "$CASE.tmp"
  mv "$CASE.tmp" "$CASE/solana/canonical-devnet-identity.json"
}
new_case new-fact && change_a_fact && commit_main
publish || fail "a changed fact must be published"
[[ -n "$(remote_branch)" ]] || fail "a changed fact must reach the publication branch"
grep -Fq 'pr create' "$CASE.gh" || fail "a changed fact must open a pull request"
[[ "$(git -C "$CASE.origin" show "$BRANCH:solana/canonical-devnet-identity.json" | jq -r .total_minted_base_units)" == 1000000000000000000 ]] \
  || fail "the published record must hold the verified fact"

new_case new-fact-open-branch && change_a_fact && commit_main
git -C "$CASE" push -q origin "main:refs/heads/$BRANCH"
echo later > "$CASE/later" && commit_main
# Emulate actions/checkout's default single-commit clone.
git clone -q --depth 1 -b main "file://$CASE.origin" "$CASE.shallow"
CASE="$CASE.shallow"
git -C "$CASE" config user.name test && git -C "$CASE" config user.email test@example.invalid
echo '[]' > "$CASE.gh.open"
publish || fail "a changed fact must update the branch it descends from"
git -C "$TMP/new-fact-open-branch.origin" merge-base --is-ancestor main "$BRANCH" || fail "the update must be a fast-forward from main"

new_case recorded-meanwhile && change_a_fact && commit_main
stale="$(git -C "$CASE" rev-parse HEAD)"
cp "$ROOT/solana/canonical-devnet-identity.json" "$CASE/solana/" && commit_main
git -C "$CASE" reset -q --hard "$stale"
publish || fail "a fact that main recorded during the run must not fail"
[[ -z "$(remote_branch)" ]] || fail "a fact that main recorded during the run must not be published again"

new_case new-fact-old-branch && change_a_fact && commit_main && leave_old_branch
before="$(remote_branch)"
if publish; then fail "a changed fact must not replace a branch it does not descend from"; fi
[[ "$(remote_branch)" == "$before" ]] || fail "the old publication branch must be left as it is"
grep -Fq 'Refusing to overwrite the existing publication branch' "$CASE.log" || fail "the refusal must be explained"
echo "Publisher publishes changed facts and never overwrites an unrelated branch."

# Squash merges leave the original PR tip outside the history of main.
merged_tip() {
  jq -n --arg branch "$BRANCH" --arg sha "$(remote_branch)" '
    [{number:839, state:"MERGED", baseRefName:"main", headRefName:$branch,
      headRefOid:$sha, isCrossRepository:false, mergedAt:"2026-11-13T04:42:08Z"}]' > "$CASE.gh.history"
}
new_case merged-tip && change_a_fact && commit_main && leave_old_branch && merged_tip
before="$(remote_branch)"
previous="$(git -C "$CASE" show main:solana/canonical-devnet-identity.json | jq -r .verification_run_id)"
next="$BRANCH-after-$previous"
publish || fail "a confirmed squash merge should allow a fresh review branch"
[[ "$(remote_branch)" == "$before" ]] || fail "the merged tip changed"
git -C "$CASE.origin" merge-base --is-ancestor main "$next" || fail "the new candidate must descend from main"
grep -Fq "pr create --base main --head $next " "$CASE.gh" || fail "the new PR must target main"

# A second run while the PR is in review cannot start another PR or overwrite the proposal.
tip="$(git -C "$CASE.origin" rev-parse "$next")"
jq -n --arg branch "$next" --arg sha "$tip" '
  [{headRefName:$branch,headRefOid:$sha,isCrossRepository:false,url:"https://example.invalid/test/test/pull/1000"}]' > "$CASE.gh.open"
git -C "$CASE" reset -q --hard main
: > "$CASE.output"
publish || fail "the same facts should remain pending in the original PR"
grep -Fxq 'PUBLICATION_STATUS=PR_PENDING' "$CASE.output" || fail "the PR is still pending"
if grep -Fq 'pr create' "$CASE.gh"; then fail "duplicate PR"; fi
[[ "$(git -C "$CASE.origin" rev-parse "$next")" == "$tip" ]] || fail "proposal changed during review"
echo "Publisher recovers from an exact merged tip and reuses the pending review."
git -C "$CASE" reset -q --hard main
touch "$CASE.gh.moved"
: > "$CASE.output"
if publish; then fail "the pending review must still point at the verified head"; fi
[[ ! -s "$CASE.output" ]] || fail "a moved review must not be reported as pending"

case_id=0
for mismatch in '.[0].state = "CLOSED"' '.[0].isCrossRepository = true' '.[0].headRefOid = "wrong"' \
                '.[0].baseRefName = "other"' '.[0].headRefName = "other"' '.[0].mergedAt = null'; do
  new_case "untrusted-$((++case_id))" && change_a_fact && commit_main && leave_old_branch && merged_tip
  jq "$mismatch" "$CASE.gh.history" > "$CASE.tmp" && mv "$CASE.tmp" "$CASE.gh.history"
  if publish; then fail "untrusted history accepted: $mismatch"; fi
  [[ "$(git -C "$CASE.origin" for-each-ref refs/heads | wc -l)" == 2 ]] || fail "unexpected fallback branch"
done
new_case list-error && change_a_fact && commit_main
rm "$CASE.gh.open"
if publish; then fail "PR lookup failure must stop publication"; fi
[[ -z "$(remote_branch)" ]] || fail "pushed with unknown PR state"

new_case malformed-pr && change_a_fact && commit_main
jq -n --arg ref "$BRANCH" '[{headRefName:$ref}]' > "$CASE.gh.open"
if publish; then fail "a missing PR URL or repository identity must not allow a push"; fi
[[ -z "$(remote_branch)" ]] || fail "pushed with incomplete PR evidence"

new_case multiple-pr && change_a_fact && commit_main
jq -n --arg ref "$BRANCH" --arg sha "$(git -C "$CASE" rev-parse HEAD)" '
  [1,2] | map({headRefName:$ref,headRefOid:$sha,isCrossRepository:false,url:("https://example.invalid/pull/" + tostring)})' > "$CASE.gh.open"
if publish; then fail "ambiguous open reviews must stop publication"; fi
grep -Fq 'Multiple publication PRs' "$CASE.log" || fail "ambiguity must be explained"

new_case unsigned && change_a_fact && commit_main
touch "$CASE.gh.unsigned"
if publish; then fail "an unsigned publication must be refused"; fi
grep -Fq 'lacks a verified signature' "$CASE.log" || fail "the signature check did not run"
[[ -z "$(remote_branch)" ]] || fail "unsigned candidate reached a branch"
if grep -Fq 'pr create' "$CASE.gh"; then fail "no PR for an unsigned candidate"; fi

new_case in-review && change_a_fact && commit_main
git -C "$CASE" push -q origin "main:refs/heads/$BRANCH"
before="$(remote_branch)"
echo "$BRANCH" > "$CASE.gh.branch"
jq -n --arg ref "$BRANCH" --arg sha "$before" '
  [{headRefName:$ref,headRefOid:$sha,isCrossRepository:false,url:"https://example.invalid/test/test/pull/1"}]' > "$CASE.gh.open"
echo later > "$CASE/later" && commit_main
if publish; then fail "an open proposal with different facts must not be changed even by fast-forward"; fi
grep -Fq 'Different evidence is already under review' "$CASE.log" || fail "unknown reason for refusal"
[[ "$(remote_branch)" == "$before" ]] || fail "changed the proposal under review"
if grep -Fq 'api repos/test/test/git/trees' "$CASE.gh"; then fail "attempted a write during review"; fi

new_case newer-evidence && commit_main
stale="$(git -C "$CASE" rev-parse HEAD)"
echo '{}' > "$CASE/solana/reconciliation-metadata.json" && commit_main
git -C "$CASE" reset -q --hard "$stale"
if publish; then fail "a different receipt on current main must not be ignored"; fi
[[ -z "$(remote_branch)" ]] || fail "stale checkout must not propose overwriting a newer receipt"

new_case extra-receipt && commit_main
stale="$(git -C "$CASE" rev-parse HEAD)"
echo '{}' > "$CASE/solana/reconciliation-tx-extra.json" && commit_main
git -C "$CASE" reset -q --hard "$stale"
if publish; then fail "a transaction receipt found only on current main must not be ignored"; fi
grep -Fq 'Main changed during reconciliation' "$CASE.log" || fail "remote-only receipt mismatch was missed"

new_case rejected && change_a_fact && commit_main
printf '#!/bin/sh\nexit 1\n' > "$CASE.origin/hooks/pre-receive"
chmod +x "$CASE.origin/hooks/pre-receive"
if publish; then fail "a rejected push is a failed publication"; fi
grep -Fxq 'PUBLICATION_STATUS=PUSH_FAILED' "$CASE.output" || fail "push failure must be recorded without guessing the cause"
if grep -Fq 'pr create' "$CASE.gh"; then fail "no PR after a rejected push"; fi
echo "Publisher stops on stale evidence, untrusted history, lookup errors and rejected pushes."
