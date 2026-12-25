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
echo "$*" >> "$GH_CALLS"
SH
chmod +x "$TMP/bin/gh"

# new_case <name>: a repository whose main holds the committed Solana record.
new_case() {
  CASE="$TMP/$1"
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
publish || fail "a changed fact must update the branch it descends from"
git -C "$CASE.origin" merge-base --is-ancestor main "$BRANCH" || fail "the update must be a fast-forward from main"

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
