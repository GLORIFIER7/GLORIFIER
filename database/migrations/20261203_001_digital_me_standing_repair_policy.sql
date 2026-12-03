-- Apply as the reviewed schema owner after merging the matching application
-- change. An empty policy table leaves standing authorization disabled.
BEGIN;
SET LOCAL lock_timeout = '3s';

CREATE TABLE public.digital_me_standing_repair_policy (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  generation text NOT NULL CHECK (generation ~ '^[0-9a-f]{32}$'),
  starts_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CHECK (isfinite(starts_at) AND isfinite(expires_at)),
  CHECK (expires_at > starts_at AND expires_at <= starts_at + interval '30 days')
);

REVOKE ALL ON public.digital_me_standing_repair_policy FROM PUBLIC, glorifier_dispatcher_grant_reader, glorifier_worker_app_rw;

CREATE OR REPLACE FUNCTION public.read_digital_me_dispatcher_grant(target_mission text, target_base text)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  WITH mission AS (
    SELECT m.*,
      CASE WHEN jsonb_typeof(m.payload->'objective') = 'string'
        AND pg_input_is_valid(m.payload->>'objective', 'jsonb')
        THEN (m.payload->>'objective')::jsonb END AS objective
    FROM public.glorifier_autopilot_missions AS m
    WHERE m.id = target_mission
      AND m.requester = 'github:32674233'
      AND m.status IN ('blocked', 'executing')
  ), specified AS (
    SELECT g.envelope, g.expires_at, g.revoked_at
    FROM public.digital_me_dispatcher_grants AS g
    JOIN mission AS m ON m.id = g.mission_id
    WHERE g.base_sha = target_base
  )
  SELECT envelope
  FROM specified
  WHERE revoked_at IS NULL AND expires_at > statement_timestamp()
  UNION ALL
  SELECT jsonb_build_object(
    'repository', 'GLORIFIER7/GLORIFIER',
    'delegationId', 'digital-me-standing-' || p.generation || '-' || substr(m.id, 16),
    'standingGeneration', p.generation,
    'contextId', m.id,
    'base', target_base,
    'recipeId', 'dispatcher-receipt-limit',
    'delegator', 'github:32674233',
    'principal', 'digital-me',
    'capabilities', jsonb_build_array('digital-me.prepare-repair', 'digital-me.publish-draft'),
    'resourceScopes', jsonb_build_array('GLORIFIER7/GLORIFIER'),
    'dataScopes', jsonb_build_array('public-source'),
    'maxRisk', 'low',
    'maxValue', 0,
    'currency', 'USD',
    'expiresAt', to_char(p.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'revocable', true,
    'humanApprovalRequired', false
  )
  FROM mission AS m
  CROSS JOIN public.digital_me_standing_repair_policy AS p
  WHERE NOT EXISTS (SELECT 1 FROM specified)
    AND p.revoked_at IS NULL
    AND m.created_at >= p.starts_at
    AND m.created_at <= statement_timestamp()
    AND p.starts_at <= statement_timestamp()
    AND p.expires_at > statement_timestamp()
    AND target_base ~ '^[0-9a-f]{40}$'
    AND jsonb_typeof(m.objective) = 'object'
    AND m.objective->'schemaVersion' = '1'::jsonb
    AND m.objective->>'repository' = 'GLORIFIER7/GLORIFIER'
    AND m.objective->>'intent' = 'fix'
    AND m.objective->'executionAuthorized' = 'false'::jsonb
    AND m.objective->>'sourceSnapshotSha' = target_base
    AND m.objective->'target'->>'kind' = 'issue'
    AND m.objective->'target'->'number' = '471'::jsonb
    AND m.objective->'target'->'headSha' = 'null'::jsonb
    AND m.objective->>'commentId' ~ '^[1-9][0-9]{0,15}$'
    AND jsonb_typeof(m.objective->'commentId') = 'number'
    AND m.idempotency_key = 'github:GLORIFIER7/GLORIFIER:comment:' || (m.objective->>'commentId')
    AND m.id = 'mission-coding-' || encode(sha256(convert_to(m.idempotency_key, 'UTF8')), 'hex')
    AND m.payload->>'id' = m.id
    AND m.payload->>'requester' = m.requester
    AND m.payload->>'status' = m.status
    AND m.payload->>'version' = m.version::text
    AND m.payload->>'idempotencyKey' = m.idempotency_key
    AND m.payload->>'title' = 'GitHub fix #471'
    AND m.payload->'steps' = '[]'::jsonb;
$$;

REVOKE ALL ON FUNCTION public.read_digital_me_dispatcher_grant(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.read_digital_me_dispatcher_grant(text, text) TO glorifier_dispatcher_grant_reader;

COMMIT;
