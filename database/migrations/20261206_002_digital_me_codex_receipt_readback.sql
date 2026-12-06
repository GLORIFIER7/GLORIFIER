BEGIN;
SET LOCAL lock_timeout = '3s';
-- Readback is independent of finalization. No table or EXECUTE privileges
-- are granted here; the existing independent login needs separate approval.
DO $$
BEGIN
  IF current_user IS DISTINCT FROM (SELECT pg_get_userbyid(relowner) FROM pg_class
       WHERE oid='public.digital_me_codex_merge_receipts'::regclass)
  THEN RAISE insufficient_privilege USING MESSAGE='receipt ledger owner required'; END IF;
END
$$;
CREATE FUNCTION public.read_digital_me_codex_merge_receipt(intent jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE expected bigint; bound jsonb; result jsonb;
BEGIN
  IF session_user <> 'digital_me_receipt_verifier_login' THEN RAISE insufficient_privilege USING MESSAGE='independent verifier required'; END IF;
  IF NOT coalesce(jsonb_typeof(intent)='object' AND length(intent::text)<=4096
      AND intent @> '{"schemaVersion":1,"repository":"GLORIFIER7/GLORIFIER","expectedStatus":"blocked","expectedPhase":"awaiting-review","recipeId":"scheduler-evidence-exact-name","reviewerId":32674233}'::jsonb
      AND intent->>'missionId' ~ '^mission-coding-[a-f0-9]{64}$'
      AND intent->>'grantId' ~ ('^digital-me-standing-[a-f0-9]{32}-'||substr(intent->>'missionId',16)||'$')
      AND intent->>'base' ~ '^[a-f0-9]{40}$' AND intent->>'head' ~ '^[a-f0-9]{40}$'
      AND intent->>'mergeSha' ~ '^[a-f0-9]{40}$' AND intent->>'sourceSha' ~ '^[a-f0-9]{40}$'
      AND intent->>'head'<>intent->>'base' AND intent->>'mergeSha'<>intent->>'head' AND intent->>'mergeSha'<>intent->>'base'
      AND intent->>'candidateDigest' ~ '^[a-f0-9]{64}$'
      AND jsonb_typeof(intent->'pr')='number' AND intent->>'pr' ~ '^[1-9][0-9]{0,14}$'
      AND jsonb_typeof(intent->'expectedVersion')='number' AND intent->>'expectedVersion' ~ '^[1-9][0-9]{0,15}$'
      AND intent->>'checkedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?Z$'
      AND intent->>'mergedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?Z$'
      AND jsonb_typeof(intent->'checkIds')='array',false)
    THEN RETURN '{"status":"indeterminate"}'; END IF;
  IF jsonb_array_length(intent->'checkIds')<>6 OR EXISTS(SELECT 1 FROM jsonb_array_elements(intent->'checkIds') a(v) WHERE jsonb_typeof(v)<>'number' OR v::text !~ '^[1-9][0-9]{0,15}$' OR (v::text)::numeric>9007199254740991)
      OR (SELECT count(DISTINCT v) FROM jsonb_array_elements(intent->'checkIds') a(v))<>6
    THEN RETURN '{"status":"indeterminate"}'; END IF;
  expected:=(intent->>'expectedVersion')::bigint; IF expected>=9007199254740991 THEN RETURN '{"status":"indeterminate"}'; END IF;
  -- Exact original intent; checkedAt freshness applies to writes, not to
  -- looking up evidence already recorded in a committed transaction.
  bound:=intent-ARRAY['checkedAt','checkIds'] || jsonb_build_object('checkIds',(SELECT jsonb_agg(v ORDER BY v) FROM jsonb_array_elements(intent->'checkIds') a(v)));
  IF (SELECT count(*) FROM jsonb_object_keys(bound))<>17 THEN RETURN '{"status":"indeterminate"}'; END IF;
  SELECT CASE
    WHEN r.binding=bound AND r.merge_sha=intent->>'mergeSha'
      AND m.version=expected+1 AND m.status='completed'
      AND m.payload @> jsonb_build_object('status','completed','version',expected+1)
      AND p @> jsonb_build_object('phase','merged-reconciled','mergeSha',intent->'mergeSha')
    THEN jsonb_build_object('status','committed','missionId',m.id,'version',m.version,
      'pr',intent->'pr','head',intent->'head','mergeSha',intent->'mergeSha','candidateDigest',intent->'candidateDigest')
    WHEN r.mission_id IS NULL AND m.version=expected AND m.status='blocked'
      AND m.payload->>'verificationState'='pending-external-evidence'
      AND p->>'phase'='awaiting-review' AND NOT (p ? 'mergeSha')
    THEN '{"status":"absent"}'::jsonb
    ELSE '{"status":"indeterminate"}'::jsonb END INTO result
  FROM public.glorifier_autopilot_missions m
  LEFT JOIN public.digital_me_codex_merge_receipts r ON r.mission_id=m.id
  CROSS JOIN LATERAL (SELECT m.payload->'dispatcher' AS p) d
  WHERE m.id=intent->>'missionId' AND m.requester='github:32674233'
    AND public.digital_me_is_codex_mission(m.id,m.requester,m.idempotency_key,m.status,m.version,m.payload)
    AND m.lease_owner IS NULL AND m.lease_expires_at IS NULL
    AND m.payload->>'leaseOwner' IS NULL AND m.payload->>'leaseExpiresAt' IS NULL
    AND p @> jsonb_build_object('recipeId',intent->'recipeId','grantId',intent->'grantId',
       'base',intent->'base','head',intent->'head','pr',intent->'pr','digest',intent->'candidateDigest','attempts',1)
    AND p->'codexScope' @> jsonb_build_object('missionId',m.id,'sourceSha',intent->'base',
       'recipeId',intent->'recipeId','candidateDigest',intent->'candidateDigest','submitter','github:199175422','maximumCostMicrousd',0)
    AND p->'provenance'->-1 @> jsonb_build_object('outcome','SIGNED_DRAFT_VERIFIED','signatureVerified',true,
       'ciJobsCreated',true,'head',intent->'head','pr',intent->'pr','candidateDigest',intent->'candidateDigest');
  RETURN coalesce(result,'{"status":"indeterminate"}'::jsonb);
END
$$;
REVOKE ALL ON FUNCTION public.read_digital_me_codex_merge_receipt(jsonb) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_proc p
    CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f',p.proowner))) a
    WHERE p.oid='public.read_digital_me_codex_merge_receipt(jsonb)'::regprocedure AND a.grantee<>p.proowner
  ) THEN RAISE insufficient_privilege USING MESSAGE='unexpected default privilege on Codex receipt readback'; END IF;
END
$$;
COMMIT;
