-- Opt-in candidate: no grants or standing policy rows are inserted by this migration.
-- The existing schema owner can bind one genuine authenticated proposal after
-- protected source review. Null scope retains the old issue-only policy.
BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE public.digital_me_standing_repair_policy ADD COLUMN codex_scope jsonb;
ALTER TABLE public.digital_me_standing_repair_policy ADD CONSTRAINT digital_me_exact_codex_scope
CHECK (codex_scope IS NULL OR (
  jsonb_typeof(codex_scope) = 'object'
  AND codex_scope ?& ARRAY['missionId','sourceSha','proposalNumber','proposalHead','commentId','submitter','recipeId','candidateDigest','paths','maximumCostMicrousd']
  AND (codex_scope - ARRAY['missionId','sourceSha','proposalNumber','proposalHead','commentId','submitter','recipeId','candidateDigest','paths','maximumCostMicrousd']) = '{}'::jsonb
  AND coalesce(codex_scope->>'missionId' ~ '^mission-coding-[0-9a-f]{64}$',false)
  AND coalesce(codex_scope->>'sourceSha' ~ '^[0-9a-f]{40}$',false)
  AND coalesce(codex_scope->>'proposalHead' ~ '^[0-9a-f]{40}$',false)
  AND codex_scope->>'proposalHead' <> codex_scope->>'sourceSha'
  AND jsonb_typeof(codex_scope->'proposalNumber') = 'number'
  AND coalesce(codex_scope->>'proposalNumber' ~ '^[1-9][0-9]{0,14}$',false)
  AND jsonb_typeof(codex_scope->'commentId') = 'number'
  AND coalesce(codex_scope->>'commentId' ~ '^[1-9][0-9]{0,15}$',false)
  AND codex_scope->>'missionId' = 'mission-coding-' ||
      encode(sha256(convert_to('github:GLORIFIER7/GLORIFIER:comment:' || (codex_scope->>'commentId'), 'UTF8')), 'hex')
  AND codex_scope->'submitter' = '"github:199175422"'::jsonb
  AND codex_scope->'recipeId' = '"scheduler-evidence-exact-name"'::jsonb
  AND coalesce(codex_scope->>'candidateDigest' ~ '^[0-9a-f]{64}$',false)
  AND codex_scope->'paths' = '["scripts/governed-repair-intake.mjs","scripts/governed-repair-intake.test.mjs"]'::jsonb
  AND codex_scope->'maximumCostMicrousd' = '0'::jsonb
  AND expires_at <= starts_at + interval '7 days'
) IS TRUE);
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
  SELECT s.envelope
  FROM specified AS s
  WHERE s.revoked_at IS NULL AND s.expires_at > statement_timestamp()
    AND EXISTS (SELECT 1 FROM mission WHERE objective->'schemaVersion' = '1'::jsonb)
  UNION ALL
  SELECT jsonb_build_object(
    'repository', 'GLORIFIER7/GLORIFIER',
    'delegationId', 'digital-me-standing-' || p.generation || '-' || substr(m.id, 16),
    'standingGeneration', p.generation,
    'contextId', m.id,
    'base', target_base,
    'recipeId', CASE WHEN p.codex_scope IS NULL THEN 'dispatcher-receipt-limit'
                     ELSE 'scheduler-evidence-exact-name' END,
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
  ) || CASE WHEN p.codex_scope IS NULL THEN '{}'::jsonb
            ELSE jsonb_build_object('codexScope', p.codex_scope) END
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
    AND m.objective->>'repository' = 'GLORIFIER7/GLORIFIER'
    AND m.objective->>'intent' = 'fix'
    AND m.objective->'executionAuthorized' = 'false'::jsonb
    AND m.objective->>'sourceSnapshotSha' = target_base
    AND m.objective->>'commentId' ~ '^[1-9][0-9]{0,15}$'
    AND jsonb_typeof(m.objective->'commentId') = 'number'
    AND m.idempotency_key = 'github:GLORIFIER7/GLORIFIER:comment:' || (m.objective->>'commentId')
    AND m.id = 'mission-coding-' || encode(sha256(convert_to(m.idempotency_key, 'UTF8')), 'hex')
    AND m.payload->>'id' = m.id
    AND m.payload->>'requester' = m.requester
    AND m.payload->>'status' = m.status
    AND m.payload->>'version' = m.version::text
    AND m.payload->>'idempotencyKey' = m.idempotency_key
    AND m.payload->'steps' = '[]'::jsonb
    AND (
      (p.codex_scope IS NULL AND m.objective->'schemaVersion' = '1'::jsonb
        AND m.objective->'target'->>'kind' = 'issue'
        AND m.objective->'target'->'number' = '471'::jsonb
        AND m.objective->'target'->'headSha' = 'null'::jsonb
        AND m.payload->>'title' = 'GitHub fix #471')
      OR
      (p.codex_scope IS NOT NULL AND m.objective->'schemaVersion' = '2'::jsonb
        AND p.codex_scope->>'missionId' = m.id
        AND p.codex_scope->>'sourceSha' = target_base
        AND p.codex_scope->'commentId' = m.objective->'commentId'
        AND m.objective->>'submitter' = 'github:199175422'
        AND m.objective->'target'->>'kind' = 'pull_request'
        AND p.codex_scope->'proposalNumber' = m.objective->'target'->'number'
        AND p.codex_scope->>'proposalHead' = m.objective->'target'->>'headSha'
        AND m.payload->>'title' = 'GitHub proposal #' || (p.codex_scope->>'proposalNumber'))
    );
$$;

REVOKE ALL ON FUNCTION public.read_digital_me_dispatcher_grant(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.read_digital_me_dispatcher_grant(text, text) TO glorifier_dispatcher_grant_reader;


-- The legacy owner rule stays unchanged. These policies apply solely to the
-- fixed admission identity; row immutability and every state change are then
-- enforced by the invoker-scoped trigger below.
CREATE FUNCTION public.digital_me_is_codex_mission(
  mission_id text, requester_id text, mission_key text, mission_status text,
  mission_version bigint, mission_payload jsonb
) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog
AS $$
  WITH decoded AS (
    SELECT CASE WHEN jsonb_typeof(mission_payload->'objective') = 'string'
      AND pg_input_is_valid(mission_payload->>'objective','jsonb')
      THEN (mission_payload->>'objective')::jsonb END AS objective
  )
  SELECT coalesce(
    requester_id = 'github:32674233'
    AND mission_status IN ('blocked','executing','failed','completed','reconciliation-required')
    AND mission_version > 0
    AND mission_key ~ '^github:GLORIFIER7/GLORIFIER:comment:[1-9][0-9]{0,15}$'
    AND mission_key = 'github:GLORIFIER7/GLORIFIER:comment:' || (objective->>'commentId')
    AND mission_id = 'mission-coding-' || encode(sha256(convert_to(mission_key,'UTF8')),'hex')
    AND mission_payload->>'id' = mission_id AND mission_payload->>'requester' = requester_id
    AND mission_payload->>'status' = mission_status AND mission_payload->>'version' = mission_version::text
    AND mission_payload->>'idempotencyKey' = mission_key AND mission_payload->'steps' = '[]'::jsonb
    AND jsonb_typeof(objective->'commentId') = 'number'
    AND jsonb_typeof(objective->'target'->'number') = 'number'
    AND objective->'target'->>'number' ~ '^[1-9][0-9]{0,14}$'
    AND objective->>'sourceSnapshotSha' ~ '^[0-9a-f]{40}$'
    AND objective->'target'->>'headSha' ~ '^[0-9a-f]{40}$'
    AND objective->'target'->>'headSha' <> objective->>'sourceSnapshotSha'
    AND mission_payload->>'title' = 'GitHub proposal #' || (objective->'target'->>'number')
    AND objective @> '{"schemaVersion":2,"submitter":"github:199175422","repository":"GLORIFIER7/GLORIFIER","intent":"fix","executionAuthorized":false,"target":{"kind":"pull_request"}}'::jsonb,
    false) FROM decoded;
$$;
REVOKE ALL ON FUNCTION public.digital_me_is_codex_mission(text,text,text,text,bigint,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.digital_me_is_codex_mission(text,text,text,text,bigint,jsonb) TO digital_me_dispatcher;

-- Separate opt-in inbox: the restricted admission identity can record a
-- blocked, unauthorised observation, never issue a grant or claim a lease.
GRANT EXECUTE ON FUNCTION public.digital_me_is_codex_mission(text,text,text,text,bigint,jsonb) TO digital_me_admission;
GRANT INSERT, SELECT ON public.glorifier_autopilot_missions TO digital_me_admission;
CREATE POLICY digital_me_codex_admission_insert ON public.glorifier_autopilot_missions
FOR INSERT TO digital_me_admission WITH CHECK (
  public.digital_me_is_codex_mission(id,requester,idempotency_key,status,version,payload)
  AND status = 'blocked' AND version = 1
  AND next_run_at IS NULL AND lease_owner IS NULL AND lease_expires_at IS NULL
  AND payload @> '{"steps":[],"evidenceRefs":[],"verificationState":"not-started"}'::jsonb
  AND NOT (payload ?| ARRAY['dispatcher','leaseOwner','leaseExpiresAt','nextRunAt','approval','executionAuthorized','publicationAuthorized'])
);

-- Readback for INSERT ... RETURNING and the duplicate-comment conflict read.
-- Limited to Codex proposal missions; no UPDATE or DELETE is granted.
CREATE POLICY digital_me_codex_admission_read ON public.glorifier_autopilot_missions
FOR SELECT TO digital_me_admission
USING (public.digital_me_is_codex_mission(id,requester,idempotency_key,status,version,payload));

CREATE POLICY digital_me_codex_advisory_read ON public.glorifier_autopilot_missions
FOR SELECT TO digital_me_dispatcher
USING (public.digital_me_is_codex_mission(id,requester,idempotency_key,status,version,payload));

CREATE POLICY digital_me_codex_claim_scope ON public.glorifier_autopilot_missions
FOR UPDATE TO digital_me_dispatcher
USING (public.digital_me_is_codex_mission(id,requester,idempotency_key,status,version,payload))
WITH CHECK (public.digital_me_is_codex_mission(id,requester,idempotency_key,status,version,payload));

CREATE FUNCTION public.digital_me_fence_codex_claim() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog
AS $$
DECLARE
  old_is_codex boolean;
  new_is_codex boolean;
  old_state jsonb := OLD.payload->'dispatcher';
  next_state jsonb := NEW.payload->'dispatcher';
  grant_evidence jsonb;
  checked_at timestamptz := statement_timestamp();
BEGIN
  -- Never let the generic worker role update Codex evidence. The table
  -- owner is the independent administrative authority; other writers must
  -- be the restricted dispatcher and obey the transitions below.
  IF current_user = pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid = TG_RELID))
    THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.requester = 'github:32674233'
      AND coalesce(NEW.payload->>'title','') ~ '^GitHub proposal #[1-9][0-9]{0,14}$'
      AND NOT pg_has_role(current_user, 'digital_me_admission', 'USAGE') THEN
      RAISE insufficient_privilege USING MESSAGE='Only the restricted admission identity may insert Codex missions';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT pg_has_role(current_user, 'digital_me_dispatcher', 'USAGE') THEN
    IF (OLD.requester = 'github:32674233' AND coalesce(OLD.payload->>'title','') ~ '^GitHub proposal #[1-9][0-9]{0,14}$')
      OR (NEW.requester = 'github:32674233' AND coalesce(NEW.payload->>'title','') ~ '^GitHub proposal #[1-9][0-9]{0,14}$') THEN
      RAISE insufficient_privilege USING MESSAGE='Only the restricted dispatcher may update Codex claims';
    END IF;
    RETURN NEW;
  END IF;
  old_is_codex := public.digital_me_is_codex_mission(OLD.id,OLD.requester,OLD.idempotency_key,OLD.status,OLD.version,OLD.payload);
  new_is_codex := public.digital_me_is_codex_mission(NEW.id,NEW.requester,NEW.idempotency_key,NEW.status,NEW.version,NEW.payload);
  IF NOT old_is_codex AND NOT new_is_codex THEN RETURN NEW; END IF;
  IF NOT old_is_codex OR NOT new_is_codex OR NEW.id IS DISTINCT FROM OLD.id
    OR NEW.requester IS DISTINCT FROM OLD.requester OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
    OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.version <> OLD.version + 1
    OR NEW.payload->'objective' IS DISTINCT FROM OLD.payload->'objective'
    OR NEW.payload->'title' IS DISTINCT FROM OLD.payload->'title'
    OR NEW.payload - ARRAY['status','version','dispatcher','leaseOwner','leaseExpiresAt','updatedAt','evidenceRefs','verificationState']
       IS DISTINCT FROM OLD.payload - ARRAY['status','version','dispatcher','leaseOwner','leaseExpiresAt','updatedAt','evidenceRefs','verificationState']
    OR NEW.next_run_at IS DISTINCT FROM OLD.next_run_at THEN
    RAISE insufficient_privilege USING MESSAGE='Codex mission binding is immutable';
  END IF;

  IF NEW.status = 'executing' THEN
    IF NEW.payload->'evidenceRefs' IS DISTINCT FROM OLD.payload->'evidenceRefs'
      OR NEW.payload->'verificationState' IS DISTINCT FROM OLD.payload->'verificationState' THEN
      RAISE insufficient_privilege USING MESSAGE='Codex claim cannot change verification evidence';
    END IF;
    grant_evidence := public.read_digital_me_dispatcher_grant(OLD.id,next_state->>'base');
    IF NOT coalesce(grant_evidence->>'contextId' = OLD.id
      AND grant_evidence->>'principal' = 'digital-me' AND grant_evidence->>'delegator' = OLD.requester
      AND grant_evidence->>'base' = next_state->>'base' AND grant_evidence->>'recipeId' = next_state->>'recipeId'
      AND grant_evidence->>'delegationId' = next_state->>'grantId'
      AND grant_evidence->'codexScope' = next_state->'codexScope'
      AND grant_evidence->'codexScope'->'maximumCostMicrousd' = '0'::jsonb
      AND next_state->'attempts' = '1'::jsonb
      AND NEW.lease_owner ~ '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$'
      AND NEW.payload->>'leaseOwner' = NEW.lease_owner
      AND NEW.payload->>'leaseExpiresAt' IS NOT NULL
      AND NEW.lease_expires_at = (NEW.payload->>'leaseExpiresAt')::timestamptz
      AND NEW.lease_expires_at > checked_at
      AND NEW.lease_expires_at <= least(checked_at + interval '305 seconds',(grant_evidence->>'expiresAt')::timestamptz)
      AND ((next_state->>'phase' = 'preparing' AND NOT next_state ? 'digest')
        OR (next_state->>'phase' = 'publishing' AND next_state->>'digest' = grant_evidence->'codexScope'->>'candidateDigest')),
      false) THEN RAISE insufficient_privilege USING MESSAGE='Codex claim does not match an active scoped grant'; END IF;
    IF OLD.status = 'blocked' AND OLD.version = 1 AND old_state IS NULL
      AND OLD.lease_owner IS NULL AND OLD.lease_expires_at IS NULL AND next_state->>'phase' = 'preparing' THEN RETURN NEW; END IF;
    IF OLD.status = 'executing' AND OLD.lease_owner = NEW.lease_owner AND OLD.lease_expires_at > checked_at
      AND old_state - ARRAY['phase','digest','provenance'] = next_state - ARRAY['phase','digest','provenance']
      AND ((old_state->>'phase' = 'preparing')
        OR (old_state->>'phase' = 'publishing' AND next_state->>'phase' = 'publishing')) THEN RETURN NEW; END IF;
  ELSIF NEW.lease_owner IS NULL AND NEW.lease_expires_at IS NULL
    AND NOT (NEW.payload ?| ARRAY['leaseOwner','leaseExpiresAt'])
    AND old_state - ARRAY['phase','provenance','pr','head','mergeSha']
        = next_state - ARRAY['phase','provenance','pr','head','mergeSha'] THEN
    -- Revocation never prevents quarantine, and quarantine never permits replay.
    IF OLD.status = 'executing' AND NEW.status = 'reconciliation-required'
      AND next_state->>'phase' = 'quarantined'
      AND NEW.payload->'evidenceRefs' IS NOT DISTINCT FROM OLD.payload->'evidenceRefs'
      AND NEW.payload->>'verificationState' = 'reconciliation-required' THEN RETURN NEW; END IF;
    -- These URLs are pointers to a candidate; they are not merge evidence.
    IF OLD.status = 'executing' AND old_state->>'phase' = 'publishing'
      AND NEW.status = 'blocked' AND next_state->>'phase' = 'awaiting-review'
      AND next_state->>'head' ~ '^[0-9a-f]{40}$' AND next_state->>'pr' ~ '^[1-9][0-9]{0,14}$'
      AND NOT (next_state ? 'mergeSha')
      AND NEW.payload->>'verificationState' = 'pending-external-evidence'
      AND (NEW.payload->'evidenceRefs') - ARRAY[
          'https://github.com/GLORIFIER7/GLORIFIER/pull/' || (next_state->>'pr'),
          'https://github.com/GLORIFIER7/GLORIFIER/commit/' || (next_state->>'head')
      ] = coalesce(OLD.payload->'evidenceRefs','[]'::jsonb) THEN RETURN NEW; END IF;
    -- A Git SHA asserted by the dispatcher cannot prove independent review.
    -- Leave terminal acceptance to independently verified administration.

  END IF;
  RAISE insufficient_privilege USING MESSAGE='Codex claim or recovery transition is not allowed';
END;
$$;
REVOKE ALL ON FUNCTION public.digital_me_fence_codex_claim() FROM PUBLIC;
CREATE TRIGGER digital_me_codex_claim_fence
BEFORE INSERT OR UPDATE ON public.glorifier_autopilot_missions
FOR EACH ROW EXECUTE FUNCTION public.digital_me_fence_codex_claim();

COMMIT;
