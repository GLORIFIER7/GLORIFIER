-- OWNER-ONLY standing scope for the first end-to-end Digital Me mission (Codex lane).
-- Not a migration; nothing runs it automatically, and the dispatcher login cannot
-- read or change this table. Run it yourself in the Neon SQL Editor (web), on the
-- glorifier database, as the schema owner, after step 4 of
-- docs/operations/DIGITAL-ME-FIRST-MISSION-RUNBOOK.md has admitted the proposal.
-- Requires migrations 20261204_001 and 20261205_001 on the live database.
--
-- Edit exactly one value: replace 0 in `0::bigint` with the Codex pull request
-- number. With 0, nothing matches and nothing is written.
--
-- Scope: one admitted proposal, its exact main SHA and head, the reviewed recipe
-- scheduler-evidence-exact-name, its pinned two-file candidate digest, $0, valid
-- for 24 hours from now (the window opens at that mission's admission). The dispatcher still re-verifies signed main, the Codex comment, the
-- PR head, the one-commit diff and the candidate bytes before it publishes a
-- signed draft. No merge, deploy, secret or wallet authority.
BEGIN;
SET LOCAL lock_timeout = '3s';
WITH input AS (
  SELECT 0::bigint AS proposal_number,
         'd56fa5ae71e7e3f0a75135adc6a3647f01f88d9e3baf724433e40d7697e7dead'::text AS candidate_digest
), decoded AS (
  SELECT m.*, i.proposal_number, i.candidate_digest,
    CASE WHEN jsonb_typeof(m.payload->'objective') = 'string'
      AND pg_input_is_valid(m.payload->>'objective', 'jsonb')
      THEN (m.payload->>'objective')::jsonb END AS objective
  FROM public.glorifier_autopilot_missions AS m CROSS JOIN input AS i
  WHERE i.proposal_number > 0
    AND m.payload->>'title' = 'GitHub proposal #' || i.proposal_number::text
), eligible AS (
  SELECT id, created_at, candidate_digest, objective
  FROM decoded
  WHERE id ~ '^mission-coding-[a-f0-9]{64}$'
    AND requester = 'github:32674233' AND status = 'blocked' AND version = 1
    AND payload->'dispatcher' IS NULL AND payload->'steps' = '[]'::jsonb
    AND lease_owner IS NULL AND lease_expires_at IS NULL
    AND jsonb_typeof(objective) = 'object'
    AND objective->'schemaVersion' = '2'::jsonb
    AND objective->>'repository' = 'GLORIFIER7/GLORIFIER'
    AND objective->>'intent' = 'fix'
    AND objective->'executionAuthorized' = 'false'::jsonb
    AND objective->>'submitter' = 'github:199175422'
    AND objective->'target'->>'kind' = 'pull_request'
    AND objective->'target'->'number' = to_jsonb(proposal_number)
    AND objective->'target'->>'headSha' ~ '^[a-f0-9]{40}$'
    AND objective->>'sourceSnapshotSha' ~ '^[a-f0-9]{40}$'
    AND objective->>'sourceSnapshotSha' <> objective->'target'->>'headSha'
    AND jsonb_typeof(objective->'commentId') = 'number'
    AND idempotency_key = 'github:GLORIFIER7/GLORIFIER:comment:' || (objective->>'commentId')
    AND id = 'mission-coding-' || encode(sha256(convert_to(idempotency_key, 'UTF8')), 'hex')
    -- The scope can name the mission only after admission, but the grant reader
    -- covers missions created inside the policy window. Start the window at this
    -- mission's admission; the codex_scope still binds it to this one mission.
    AND created_at <= statement_timestamp()
    AND created_at > statement_timestamp() - interval '6 days'
), single AS (
  SELECT * FROM eligible WHERE (SELECT count(*) FROM eligible) = 1
)
INSERT INTO public.digital_me_standing_repair_policy AS p (generation, starts_at, expires_at, codex_scope)
SELECT replace(gen_random_uuid()::text, '-', ''), created_at,
  statement_timestamp() + interval '24 hours',
  jsonb_build_object(
    'missionId', id,
    'sourceSha', objective->>'sourceSnapshotSha',
    'proposalNumber', objective->'target'->'number',
    'proposalHead', objective->'target'->>'headSha',
    'commentId', objective->'commentId',
    'submitter', 'github:199175422',
    'recipeId', 'scheduler-evidence-exact-name',
    'candidateDigest', candidate_digest,
    'paths', jsonb_build_array('scripts/governed-repair-intake.mjs', 'scripts/governed-repair-intake.test.mjs'),
    'maximumCostMicrousd', 0)
FROM single
ON CONFLICT (singleton) DO UPDATE
  SET generation = EXCLUDED.generation, starts_at = EXCLUDED.starts_at,
      expires_at = EXCLUDED.expires_at, revoked_at = NULL, codex_scope = EXCLUDED.codex_scope
  -- Never replace a policy that is still active; revoke it first on purpose.
  WHERE p.revoked_at IS NOT NULL OR p.expires_at <= statement_timestamp()
RETURNING generation, expires_at, codex_scope->>'missionId' AS mission_id,
  codex_scope->>'sourceSha' AS source_sha, codex_scope->>'proposalHead' AS proposal_head;
COMMIT;
-- Success is exactly one returned row. Zero rows means nothing changed: wrong PR
-- number, no admitted proposal, more than one, or an active policy already exists.
--
-- Revoke (takes effect at the next grant read, including the publication fence):
--   UPDATE public.digital_me_standing_repair_policy SET revoked_at = statement_timestamp()
--   WHERE singleton AND revoked_at IS NULL RETURNING generation, revoked_at;
