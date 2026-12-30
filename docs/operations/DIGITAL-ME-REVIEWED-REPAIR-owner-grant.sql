-- OWNER-ONLY, one-time grant for one reviewed repair from the scheduler's own list
-- (digital-me/src/dispatcher-recipe-catalog.mjs), here `scheduler-database-reason`.
-- Not a migration. Nothing runs this automatically, and the dispatcher login can
-- only read grants. Run it yourself in the Neon SQL Editor (web), on the
-- glorifier database, as the schema owner, after your `/glorifier fix` comment on
-- #471 was admitted (docs/operations/DIGITAL-ME-UNATTENDED-OPERATION.md).
--
-- Edit exactly one value: replace PASTE_MAIN_SHA_HERE with the full 40-character
-- SHA of signed main that the admission ran at. An unedited or malformed value
-- matches nothing and issues nothing.
--
-- Scope: one mission, one exact main SHA, this one reviewed repair, 24 hours, $0,
-- draft publication only, revocable. No merge, deploy, secret or wallet authority.
-- Why 24 hours: GitHub starts the scheduler every 3 to 11 hours, and the grant must still
-- be valid when a person approves the publication. Any merge to main ends it sooner.
-- What it can publish is the diff in digital-me/repairs/scheduler-database-reason.patch
-- and nothing else.
BEGIN;
SET LOCAL lock_timeout = '3s';
WITH input AS (
  SELECT 'PASTE_MAIN_SHA_HERE'::text AS base_sha,
         'scheduler-database-reason'::text AS recipe_id
), decoded AS (
  SELECT m.*, i.base_sha, i.recipe_id,
    CASE WHEN jsonb_typeof(m.payload->'objective') = 'string'
      AND pg_input_is_valid(m.payload->>'objective', 'jsonb')
      THEN (m.payload->>'objective')::jsonb END AS objective
  FROM public.glorifier_autopilot_missions AS m CROSS JOIN input AS i
  WHERE i.base_sha ~ '^[a-f0-9]{40}$'
    AND i.recipe_id IN ('scheduler-database-reason')
), eligible AS (
  SELECT id, requester, base_sha, recipe_id, statement_timestamp() + interval '24 hours' AS expiry
  FROM decoded
  WHERE id ~ '^mission-coding-[a-f0-9]{64}$'
    AND requester = 'github:32674233' AND status = 'blocked' AND version = 1
    AND payload->>'title' = 'GitHub fix #471' AND payload->'dispatcher' IS NULL
    AND payload->'steps' = '[]'::jsonb
    AND lease_owner IS NULL AND lease_expires_at IS NULL
    AND jsonb_typeof(objective) = 'object'
    AND objective->'schemaVersion' = '1'::jsonb
    AND objective->>'sourceSnapshotSha' = base_sha
    AND objective->>'repository' = 'GLORIFIER7/GLORIFIER'
    AND objective->>'intent' = 'fix'
    AND objective->'executionAuthorized' = 'false'::jsonb
    AND objective->'target'->>'kind' = 'issue'
    AND objective->'target'->'number' = '471'::jsonb
    AND objective->'target'->'headSha' = 'null'::jsonb
    AND jsonb_typeof(objective->'commentId') = 'number'
    AND idempotency_key = 'github:GLORIFIER7/GLORIFIER:comment:' || (objective->>'commentId')
    AND id = 'mission-coding-' || encode(sha256(convert_to(idempotency_key, 'UTF8')), 'hex')
    AND NOT EXISTS (SELECT 1 FROM public.digital_me_dispatcher_grants AS g WHERE g.mission_id = decoded.id)
), single AS (
  -- More than one fresh mission at this SHA is ambiguous: issue nothing.
  SELECT * FROM eligible WHERE (SELECT count(*) FROM eligible) = 1
)
INSERT INTO public.digital_me_dispatcher_grants (mission_id, base_sha, envelope, expires_at)
SELECT id, base_sha, jsonb_build_object(
  'repository','GLORIFIER7/GLORIFIER','delegationId','digital-me-grant-' || substr(id,16),
  'contextId',id,'base',base_sha,'recipeId',recipe_id,
  'delegator',requester,'principal','digital-me',
  'capabilities',jsonb_build_array('digital-me.prepare-repair','digital-me.publish-draft'),
  'resourceScopes',jsonb_build_array('GLORIFIER7/GLORIFIER'),
  'dataScopes',jsonb_build_array('public-source'),'maxRisk','low','maxValue',0,'currency','USD',
  'expiresAt',to_char(expiry AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'revocable',true,'humanApprovalRequired',false), expiry
FROM single
ON CONFLICT (mission_id, base_sha) DO NOTHING
RETURNING mission_id, base_sha, envelope->>'recipeId' AS recipe_id, expires_at;
COMMIT;
-- Success is exactly one returned row. Zero rows means nothing was issued:
-- wrong SHA, no fresh admitted mission, more than one, or a grant already exists.
--
-- Revoke this one mission's grant (takes effect at the next grant read, including
-- the publication fence). Use the mission_id and base_sha the insert returned:
--   UPDATE public.digital_me_dispatcher_grants SET revoked_at = statement_timestamp()
--   WHERE mission_id = 'PASTE_MISSION_ID_HERE' AND base_sha = 'PASTE_MAIN_SHA_HERE'
--     AND revoked_at IS NULL
--   RETURNING mission_id, revoked_at;
