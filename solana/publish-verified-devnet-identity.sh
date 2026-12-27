#!/usr/bin/env bash
set -euo pipefail

# Canonical GLR Solana Devnet publisher.
# This script is executed only by the authorized reconciliation workflow.
# It never creates or mutates a token; it only publishes identity after
# deployment provenance and independent on-chain reconciliation pass.

readonly EXPECTED_PROGRAM="TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
readonly EXPECTED_METADATA_URI="https://raw.githubusercontent.com/GLORIFIER7/GLORIFIER/main/solana/token.json"
readonly EXCLUDED_MINT="FrJhrVGjNRiB1eZpg5PTqLp9VSQS5rpwMp7jxNtEmV9G"

[[ "${GITHUB_ACTIONS:-}" == "true" ]]
[[ -n "${GH_TOKEN:-}" ]]

jq -e '
  .status == "VERIFIED_ON_CHAIN"
  and .mode == "RECONCILIATION_READ_ONLY"
  and .network == "solana-devnet"
  and .programId == "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
  and .name == "GLORIFIER"
  and .symbol == "GLR"
  and .decimals == 9
  and .totalSupply == "1000000000"
  and .mintAuthority == null
  and .freezeAuthority == null
  and .metadataUri == "https://raw.githubusercontent.com/GLORIFIER7/GLORIFIER/main/solana/token.json"
  and .metadataUriInDisplay == true
  and .commitment == "finalized"
  and .finalized == true
  and .deploymentProvenanceVerified == true
  and .transactionSemanticsVerified == true
  and .metadataPointerAuthority == null
  and .metadataUpdateAuthority == null
  and .metadataPointerAddress == .mint
  and .metadataMint == .mint
  and (.offChainMetadataSha256 | type == "string" and length == 64)
' solana/reconciliation-evidence.json >/dev/null

MINT="$(jq -r '.mint' solana/reconciliation-evidence.json)"
[[ "${MINT}" =~ ^[1-9A-HJ-NP-Za-km-z]{32,44}$ ]]
[[ "${MINT}" != "${EXCLUDED_MINT}" ]]

FOUND=0

# The reconciliation workflow may have consumed the dedicated existing-mint
# resume artifact instead of the original mint-creation workflow artifact.
# In that case deployment-provenance.json has already been digest-verified
# against the immutable resume artifact; validate that local proof and reuse it.
if [[ -f solana/deployment-provenance.json ]]; then
  jq -e --arg mint "${MINT}" '
    .network == "solana-devnet"
    and .status == "READY_FOR_VERIFICATION"
    and .programId == "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
    and .mint == $mint
    and (.deploymentRunId | type == "string" and length > 0)
    and (.provenanceSource == "IMMUTABLE_GITHUB_ACTIONS_JOB_LOG_PLUS_RESUME_EVIDENCE" or .provenanceSource == "IMMUTABLE_GITHUB_ACTIONS_ARTIFACT")
    and (.deploymentJobId | type == "string" and length > 0)
    and (.provenanceSource == "IMMUTABLE_GITHUB_ACTIONS_JOB_LOG_PLUS_RESUME_EVIDENCE" or .provenanceSource == "IMMUTABLE_GITHUB_ACTIONS_ARTIFACT")
  ' solana/deployment-provenance.json >/dev/null || {
    echo "::error::Local deployment provenance failed validation."
    exit 1
  }
  if jq -e '.replacementAuthorized == true' solana/deployment-provenance.json >/dev/null 2>&1; then
    jq -e --arg mint "${MINT}" '.replacementAuthorized == true and (.replacedMint | type == "string" and length >= 32 and length <= 44) and .replacedMint != $mint' solana/deployment-provenance.json >/dev/null || {
      echo "::error::Replacement provenance is invalid: the canonical mint must be distinct from the preserved irrecoverable mint."
      exit 1
    }
  fi
  FOUND=1
else
  RUNS_JSON="$(gh api "/repos/${GITHUB_REPOSITORY}/actions/workflows/glorifier-solana-devnet.yml/runs?event=workflow_dispatch&branch=main&per_page=100")"

while IFS= read -r RUN_ID; do
  [[ -n "${RUN_ID}" ]] || continue
  RUN_JSON="$(gh api "/repos/${GITHUB_REPOSITORY}/actions/runs/${RUN_ID}")"
  jq -e '
    .path == ".github/workflows/glorifier-solana-devnet.yml"
    and .event == "workflow_dispatch"
    and .head_branch == "main"
    and .conclusion == "success"
  ' <<<"${RUN_JSON}" >/dev/null || continue

  ARTIFACTS_JSON="$(gh api "/repos/${GITHUB_REPOSITORY}/actions/runs/${RUN_ID}/artifacts?per_page=100")"

  while IFS=$'\t' read -r ARTIFACT_ID ARTIFACT_DIGEST; do
    [[ -n "${ARTIFACT_ID}" && -n "${ARTIFACT_DIGEST}" ]] || continue

    rm -rf /tmp/glorifier-publish-evidence
    mkdir -p /tmp/glorifier-publish-evidence
    gh api "/repos/${GITHUB_REPOSITORY}/actions/artifacts/${ARTIFACT_ID}/zip" > /tmp/glorifier-publish-evidence.zip

    ACTUAL="sha256:$(sha256sum /tmp/glorifier-publish-evidence.zip | awk '{print $1}')"
    [[ "${ACTUAL}" == "${ARTIFACT_DIGEST}" ]]

    unzip -oq /tmp/glorifier-publish-evidence.zip -d /tmp/glorifier-publish-evidence
    EVIDENCE_FILE="$(find /tmp/glorifier-publish-evidence -type f -name deployment-evidence.json -print -quit || true)"
    [[ -n "${EVIDENCE_FILE}" ]] || continue

    jq -e --arg mint "${MINT}" --arg run_id "${RUN_ID}" --arg repo "${GITHUB_REPOSITORY}" '
      .network == "solana-devnet"
      and .status == "READY_FOR_VERIFICATION"
      and .programId == "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
      and .mint == $mint
      and .deploymentWorkflowRunId == $run_id
      and .deploymentWorkflowRunUrl == ("https://github.com/" + $repo + "/actions/runs/" + $run_id)
      and (.creationTransaction | type == "string" and length > 0)
      and (.metadataTransaction | type == "string" and length > 0)
      and (.tokenAccountCreationTransaction | type == "string" and length > 0)
      and (.mintTransaction | type == "string" and length > 0)
      and (.mintAuthorityRevocationTransaction | type == "string" and length > 0)
      and (.freezeAuthorityRevocationTransaction | type == "string" and length > 0)
      and (.metadataUpdateAuthorityRevocationTransaction | type == "string" and length > 0)
    ' "${EVIDENCE_FILE}" >/dev/null || continue

    jq --arg run_id "${RUN_ID}"        --arg run_url "https://github.com/${GITHUB_REPOSITORY}/actions/runs/${RUN_ID}"        --arg artifact_id "${ARTIFACT_ID}"        --arg artifact_digest "${ARTIFACT_DIGEST}"        '. + {deploymentRunId:$run_id,deploymentRunUrl:$run_url,deploymentArtifactId:$artifact_id,deploymentArtifactDigest:$artifact_digest}'        "${EVIDENCE_FILE}" > solana/deployment-provenance.json

    FOUND=1
    break 2
  done < <(
    jq -r '
      [.artifacts[]?
       | select(.expired == false)
       | select(.name == "glorifier-solana-devnet-evidence")
       | select(.digest != null and (.digest | startswith("sha256:")))]
      | sort_by(.created_at)
      | reverse
      | .[]
      | [(.id|tostring),.digest]
      | @tsv
    ' <<<"${ARTIFACTS_JSON}"
  )
done < <(
  jq -r '
    [.workflow_runs[]?
     | select(.event == "workflow_dispatch")
     | select(.head_branch == "main")
     | select(.path == ".github/workflows/glorifier-solana-devnet.yml")]
    | sort_by(.created_at)
    | reverse
    | .[].id
  ' <<<"${RUNS_JSON}"
)

fi

[[ "${FOUND}" -eq 1 ]] || {
  echo "::error::No trusted successful deployment artifact matches the independently reconciled mint."
  exit 1
}

# Validate every lifecycle receipt from the independent finalized-RPC history,
# not from the older deployment artifact alone.
TRANSACTION_SEMANTICS_VERIFIED="$(jq -r '.transactionSemanticsVerified // false' solana/reconciliation-evidence.json)"
[[ "$TRANSACTION_SEMANTICS_VERIFIED" == "true" ]] || {
  echo "::error::Transaction-level semantics are not verified; refusing to publish canonical identity."
  exit 1
}
bash solana/validate-finalized-transaction-evidence.sh solana/reconciliation-evidence.json

METADATA_SHA256="$(jq -r '.offChainMetadataSha256' solana/reconciliation-evidence.json)"
[[ "$METADATA_SHA256" =~ ^[0-9a-f]{64}$ ]]

jq --arg mint "$MINT" \
   --arg creation "$(jq -r '.creationTransaction' solana/reconciliation-evidence.json)" \
   --arg metadata "$(jq -r '.metadataTransaction' solana/reconciliation-evidence.json)" \
   --arg account "$(jq -r '.tokenAccountCreationTransaction' solana/reconciliation-evidence.json)" \
   --arg mint_tx "$(jq -r '.mintTransaction' solana/reconciliation-evidence.json)" \
   --arg mint_auth "$(jq -r '.mintAuthorityRevocationTransaction' solana/reconciliation-evidence.json)" \
   --arg freeze_auth "$(jq -r '.freezeAuthorityRevocationTransaction' solana/reconciliation-evidence.json)" \
   --arg metadata_auth "$(jq -r '.metadataUpdateAuthorityRevocationTransaction' solana/reconciliation-evidence.json)" \
   --arg metadata_pointer_auth "$(jq -r '.metadataPointerAuthorityRevocationTransaction' solana/reconciliation-evidence.json)" \
   --arg metadata_sha256 "$METADATA_SHA256" \
   --arg total_minted_base_units "$(jq -r '.totalMintedBaseUnits' solana/reconciliation-evidence.json)" \
   --arg transaction_semantics_verified "$TRANSACTION_SEMANTICS_VERIFIED" \
   --arg run_id "$GITHUB_RUN_ID" \
   --arg run_url "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID" \
   --arg verified_at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '
  .canonical_mint=$mint
  | .creation_transaction=$creation
  | .metadata_transaction=$metadata
  | .token_account_creation_transaction=$account
  | .mint_transaction=$mint_tx
  | .authority_revocation_transaction=$mint_auth
  | .freeze_authority_revocation_transaction=$freeze_auth
  | .metadata_update_authority_revocation_transaction=$metadata_auth
  | .metadata_pointer_authority_revocation_transaction=$metadata_pointer_auth
  | .metadata_sha256=$metadata_sha256
  | .total_minted_base_units=$total_minted_base_units
  | .status="VERIFIED_ON_CHAIN"
  | .transaction_semantics_verified=($transaction_semantics_verified == "true")
  | .verification_run_id=$run_id
  | .verification_run_url=$run_url
  | .verified_at=$verified_at
  | .next_action="Independent finalized read-only reconciliation and deployment provenance verification passed; canonical publication still requires protected PR approval."
' solana/canonical-devnet-identity.json > solana/canonical-devnet-identity.json.tmp

mv solana/canonical-devnet-identity.json.tmp solana/canonical-devnet-identity.json

jq -e --arg mint "$MINT" --arg metadata_sha256 "$METADATA_SHA256" '
  .status == "VERIFIED_ON_CHAIN"
  and .canonical_mint == $mint
  and .metadata_sha256 == $metadata_sha256
  and .total_minted_base_units == "1000000000000000000"
  and .verification_run_id
  and .verification_run_url
  and .verified_at
  and (.transaction_semantics_verified == true or .transaction_semantics_verified == false)
' solana/canonical-devnet-identity.json >/dev/null

cat > solana/verified-publication.json <<EOF
{
  "status": "VERIFIED_ON_CHAIN",
  "mint": "${MINT}",
  "verificationRunId": "${GITHUB_RUN_ID}",
  "verificationRunUrl": "${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}",
  "publishedBy": "GLORIFIER Solana Devnet reconciliation workflow"
}
EOF

# Keep one review per change, even when a squash merge left the old branch behind.
readonly PRIMARY="automation/glorifier-solana-devnet-verified"
readonly IDENTITY=solana/canonical-devnet-identity.json
readonly PUBLICATION=solana/verified-publication.json
git fetch --no-tags origin refs/heads/main:refs/remotes/origin/main
git diff --cached --quiet || { echo "::error::Unexpected staged changes before publication."; exit 1; }

shopt -s nullglob
EVIDENCE_FILES=(
  solana/deployment-provenance.json
  solana/reconciliation-evidence.json
  solana/reconciliation-metadata.json
  solana/reconciliation-tx-*.json
)
git add -- "$IDENTITY" "$PUBLICATION" "${EVIDENCE_FILES[@]}"
git diff --cached --check

# Compare the index with the actual fetched revision, not the checkout at job start.
# Only timestamps and verification run pointers can change without a new review.
same_facts() {
  local ref="$1"
  git diff --cached --quiet "$ref" -- "${EVIDENCE_FILES[@]}" 'solana/reconciliation-tx-*.json' &&
    git show "$ref:$IDENTITY" | jq -e --slurpfile candidate "$IDENTITY" '
      def facts: del(.verification_run_id, .verification_run_url, .verified_at);
      facts == ($candidate[0] | facts)' >/dev/null &&
    git show "$ref:$PUBLICATION" | jq -e --slurpfile candidate "$PUBLICATION" '
      def facts: del(.verificationRunId, .verificationRunUrl);
      facts == ($candidate[0] | facts)' >/dev/null
}
if same_facts origin/main; then
  echo "Main already records this verified identity, so there is nothing new to publish."
  echo "PUBLICATION_STATUS=ALREADY_PUBLISHED" >> "${GITHUB_OUTPUT:-/dev/null}"
  exit 0
fi
if [[ "$(git rev-parse HEAD)" != "$(git rev-parse origin/main)" ]]; then
  echo "::error::Main changed during reconciliation. Recheck the latest revision before proposing changes."
  exit 1
fi

# A missing or truncated list is not proof that no other review is open.
OPEN="$(gh pr list --base main --state open --limit 100 --json headRefName,headRefOid,isCrossRepository,url |
  jq -ce --arg prefix "$PRIMARY" '
    if type != "array" or length >= 100 then error("Incomplete PR lookup") else
      map(select(.headRefName | startswith($prefix)) |
        if (.isCrossRepository | type) != "boolean" or (.headRefOid | test("^[0-9a-f]{40}$") | not)
          or (.url | type != "string" or length == 0) then error("Incomplete publication PR")
        else select(.isCrossRepository == false) end)
    end | if length > 1 then error("Multiple publication PRs are open") else .[0] // {} end')"
EXISTING_PR="$(jq -r '.url // empty' <<< "$OPEN")"
BRANCH="$PRIMARY"
if [[ -n "$EXISTING_PR" ]]; then
  BRANCH="$(jq -r '.headRefName' <<< "$OPEN")"
  [[ "$BRANCH" == "$PRIMARY" || "$BRANCH" =~ ^${PRIMARY}-after-[0-9]+$ ]] || {
    echo "::error::Unrecognized publication branch already in review."
    exit 1
  }
fi

# ls-remote reports transport errors separately from a successful, empty lookup.
remote_tip() {
  git ls-remote --heads origin "refs/heads/$1" | cut -f1
}
REMOTE_BRANCH_SHA="$(remote_tip "$BRANCH")"
if [[ -n "$EXISTING_PR" ]]; then
  [[ -n "$REMOTE_BRANCH_SHA" && "$REMOTE_BRANCH_SHA" == "$(jq -r '.headRefOid' <<< "$OPEN")" ]] || {
    echo "::error::Publication PR and branch disagree."
    exit 1
  }
fi

GIT_API="repos/$GITHUB_REPOSITORY/git"
verified_commit() {
  gh api "$GIT_API/commits/$1" | jq -e --arg oid "$1" '
    .sha == $oid and .verification.verified == true and .verification.reason == "valid"' >/dev/null
}
confirm_review() {
  gh pr view "$1" --json state,baseRefName,headRefName,headRefOid,isCrossRepository,isDraft |
    jq -e --arg ref "$BRANCH" --arg head "$2" --arg existing "$EXISTING_PR" '
      .state == "OPEN" and .baseRefName == "main" and .headRefName == $ref and
      .headRefOid == $head and .isCrossRepository == false and ($existing != "" or .isDraft == true)' >/dev/null
  echo "PUBLICATION_STATUS=PR_PENDING" >> "${GITHUB_OUTPUT:-/dev/null}"
}
if [[ -n "$REMOTE_BRANCH_SHA" ]]; then
  git fetch --no-tags origin "refs/heads/$BRANCH"
  [[ "$(git rev-parse FETCH_HEAD)" == "$REMOTE_BRANCH_SHA" ]] || exit 1
  if [[ -n "$EXISTING_PR" ]] && same_facts "$REMOTE_BRANCH_SHA"; then
    verified_commit "$REMOTE_BRANCH_SHA"
    confirm_review "$EXISTING_PR" "$REMOTE_BRANCH_SHA"
    echo "Verified facts already await review: $EXISTING_PR"
    exit 0
  fi
  if [[ "$(git rev-parse --is-shallow-repository)" == true ]]; then
    git fetch --no-tags --unshallow origin refs/heads/main:refs/remotes/origin/main
    [[ "$(git rev-parse HEAD)" == "$(git rev-parse origin/main)" ]] || exit 1
  fi
  if ! git merge-base --is-ancestor "${REMOTE_BRANCH_SHA}" HEAD; then
    # Never overwrite a diverged tip. Only a confirmed merge of this exact
    # same-repository head allows moving to a fresh, deterministic successor.
    if [[ -n "$EXISTING_PR" ]] || ! gh pr list --base main --head "$PRIMARY" --state all --limit 1 \
        --json state,mergedAt,headRefName,headRefOid,baseRefName,isCrossRepository |
        jq -e --arg ref "$PRIMARY" --arg sha "$REMOTE_BRANCH_SHA" '
          length == 1 and (.[0] | .state == "MERGED" and (.mergedAt | type == "string" and length > 0)
            and .headRefName == $ref and .headRefOid == $sha
            and .baseRefName == "main" and .isCrossRepository == false)' >/dev/null; then
      echo "::error::Refusing to overwrite the existing publication branch. Its exact tip has no confirmed merge."
      exit 1
    fi
    PREVIOUS="$(git show "origin/main:$IDENTITY" | jq -er '.verification_run_id | select(test("^[0-9]+$"))')"
    BRANCH="$PRIMARY-after-$PREVIOUS"
    successor="$(remote_tip "$BRANCH")"
    if [[ -n "$successor" ]]; then
      echo "::error::The successor branch already exists without a matching open PR. Inspect it before retrying."
      exit 1
    fi
    REMOTE_BRANCH_SHA=""
  fi
fi

# Let the existing Actions App sign. Do not supply author or committer fields.
# Verify the detached object against the local index before moving any ref.
BASE="$(git rev-parse HEAD)"
TREE="$(git write-tree)"
verified_commit "$BASE"
[[ "$(remote_tip main)" == "$BASE" ]] || exit 1
create_tree() {
  local path
  for path in "$IDENTITY" "$PUBLICATION" "${EVIDENCE_FILES[@]}"; do
    git show ":$path" | jq -Rs --arg path "$path" '{path:$path, mode:"100644", type:"blob", content:.}'
  done | jq -s --arg base "$(git rev-parse 'HEAD^{tree}')" '{base_tree:$base, tree:.}'
}
CREATED="$(create_tree | gh api "$GIT_API/trees" --input - | jq -er .sha)"
[[ "$CREATED" == "$TREE" ]] || { echo "::error::Unexpected publication tree."; exit 1; }
HEAD_SHA="$(gh api "$GIT_API/commits" -f message='chore(solana): publish verified GLR devnet identity' \
  -f tree="$TREE" -f "parents[]=$BASE" | jq -er '.sha | select(test("^[0-9a-f]{40}$"))')"
gh api "$GIT_API/commits/$HEAD_SHA" | jq -e --arg oid "$HEAD_SHA" --arg tree "$TREE" --arg base "$BASE" '
  .sha == $oid and .tree.sha == $tree and [.parents[].sha] == [$base]
  and .verification.verified == true and .verification.reason == "valid"' >/dev/null || {
    echo "::error::Publication commit lacks a verified signature, exact tree or exact parent."
    exit 1
  }

publish_ref() {
  if [[ -n "$REMOTE_BRANCH_SHA" ]]; then
    # GitHub enforces fast-forward ancestry as well, even if the branch races us.
    gh api -X PATCH "$GIT_API/refs/heads/$BRANCH" -f sha="$HEAD_SHA" -F force=false
  else
    gh api -X POST "$GIT_API/refs" -f ref="refs/heads/$BRANCH" -f sha="$HEAD_SHA"
  fi
}
current_main="$(remote_tip main)"
current_branch="$(remote_tip "$BRANCH")"
[[ "$current_main" == "$BASE" && "$current_branch" == "$REMOTE_BRANCH_SHA" ]] || exit 1
if ! publish_ref >/dev/null || ! observed="$(remote_tip "$BRANCH")" || [[ "$observed" != "$HEAD_SHA" ]]; then
  echo "::error::Publication ref update could not be verified. Inspect the remote before retrying."
  echo "PUBLICATION_STATUS=PUSH_FAILED" >> "${GITHUB_OUTPUT:-/dev/null}"
  exit 1
fi

if [[ -n "${EXISTING_PR}" ]]; then
  confirm_review "$EXISTING_PR" "$HEAD_SHA"
  echo "Updated existing verified identity publication PR: ${EXISTING_PR}"
else
  PR_URL="$(gh pr create --base main --head "${BRANCH}" --draft --title "chore(solana): publish verified GLR Devnet identity" --body "Automated governed publication after independent Solana Devnet reconciliation and deployment-provenance verification.

- GLR mint: ${MINT}
- Verification run: ${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}
- Deployment provenance was independently checked before this PR.
- No token creation, minting, transfer, or authority mutation occurs in this publication step.
- Human/protected-branch approval remains required for canonical identity publication.")"
  confirm_review "$PR_URL" "$HEAD_SHA"
  echo "Verified identity publication PR: ${PR_URL}"
fi
