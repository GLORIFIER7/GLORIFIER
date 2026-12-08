BEGIN;
SET LOCAL lock_timeout = '3s';
-- Review candidate; installation grants no runtime principal any access.
DO $$
BEGIN
  IF current_user IS DISTINCT FROM (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid='public.glorifier_autopilot_missions'::regclass)
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.glorifier_autopilot_missions'::regclass AND tgname='digital_me_codex_claim_fence' AND tgenabled='O')
     OR NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='glorifier_autopilot_missions' AND policyname='digital_me_codex_admission_readback')
  THEN RAISE EXCEPTION 'Codex receipt prerequisites not active'; END IF;
END
$$;
CREATE TABLE public.digital_me_codex_merge_receipts (
  mission_id text PRIMARY KEY REFERENCES public.glorifier_autopilot_missions(id),
  merge_sha text NOT NULL UNIQUE,
  binding jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
REVOKE ALL ON public.digital_me_codex_merge_receipts FROM PUBLIC;
CREATE FUNCTION public.read_digital_me_codex_review_mission(wanted text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE result jsonb;
BEGIN
  IF session_user <> 'digital_me_receipt_verifier_login' THEN RAISE insufficient_privilege USING MESSAGE='independent verifier required'; END IF;
  SELECT jsonb_build_object('id',m.id,'requester',m.requester,'idempotencyKey',m.idempotency_key,
      'status',m.status,'version',m.version,'title',m.payload->'title','objective',m.payload->'objective','dispatcher',m.payload->'dispatcher')
  INTO result FROM public.glorifier_autopilot_missions AS m WHERE m.id=wanted AND m.status='blocked'
     AND m.lease_owner IS NULL AND m.lease_expires_at IS NULL
     AND m.payload->'dispatcher'->>'phase'='awaiting-review' AND jsonb_typeof(m.payload->'dispatcher'->'codexScope')='object'
     AND public.digital_me_is_codex_mission(m.id,m.requester,m.idempotency_key,m.status,m.version,m.payload);
  RETURN result;
END
$$;
CREATE FUNCTION public.finalize_digital_me_codex_merge_receipt(intent jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE m public.glorifier_autopilot_missions%ROWTYPE; p jsonb; prior jsonb; bound jsonb; ack jsonb; now_at timestamptz:=statement_timestamp(); proof_at timestamptz; observed_at timestamptz; expected bigint; n integer;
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
    THEN RAISE invalid_parameter_value USING MESSAGE='invalid Codex receipt intent'; END IF;
  IF jsonb_array_length(intent->'checkIds')<>6 OR EXISTS(SELECT 1 FROM jsonb_array_elements(intent->'checkIds') a(v) WHERE jsonb_typeof(v)<>'number' OR v::text !~ '^[1-9][0-9]{0,15}$' OR (v::text)::numeric>9007199254740991)
      OR (SELECT count(DISTINCT v) FROM jsonb_array_elements(intent->'checkIds') a(v))<>6
    THEN RAISE invalid_parameter_value USING MESSAGE='invalid check evidence'; END IF;
  expected:=(intent->>'expectedVersion')::bigint; IF expected>=9007199254740991 THEN RAISE invalid_parameter_value; END IF;
  proof_at:=(intent->>'mergedAt')::timestamptz; observed_at:=(intent->>'checkedAt')::timestamptz;
  IF proof_at>observed_at OR observed_at>now_at+interval '30 seconds' THEN RAISE invalid_parameter_value; END IF;
  bound:=intent-ARRAY['checkedAt','checkIds'] || jsonb_build_object('checkIds',(SELECT jsonb_agg(v ORDER BY v) FROM jsonb_array_elements(intent->'checkIds') a(v)));
  IF (SELECT count(*) FROM jsonb_object_keys(bound))<>17 THEN RAISE invalid_parameter_value; END IF;
  SELECT * INTO m FROM public.glorifier_autopilot_missions WHERE id=intent->>'missionId' FOR UPDATE;
  IF NOT FOUND THEN RETURN '{"status":"stale"}'; END IF;
  p:=m.payload->'dispatcher';
  SELECT binding INTO prior FROM public.digital_me_codex_merge_receipts WHERE mission_id=m.id;
  ack:=jsonb_build_object('missionId',m.id,'version',expected+1,'pr',intent->'pr','head',intent->'head','mergeSha',intent->'mergeSha','candidateDigest',intent->'candidateDigest');
  IF FOUND THEN
    IF prior=bound AND m.version=expected+1 AND m.status='completed' AND p->>'phase'='merged-reconciled' AND p->'mergeSha'=intent->'mergeSha'
    THEN RETURN ack||'{"status":"already-recorded"}'; END IF;
    RETURN '{"status":"stale"}';
  END IF;
  IF observed_at<now_at-interval '10 minutes' OR m.version<>expected OR m.status<>'blocked'
    OR m.lease_owner IS NOT NULL OR m.lease_expires_at IS NOT NULL OR NOT coalesce(
      m.payload->>'verificationState'='pending-external-evidence'
      AND p @> jsonb_build_object('phase','awaiting-review','recipeId',intent->'recipeId','grantId',intent->'grantId',
         'base',intent->'base','head',intent->'head','pr',intent->'pr','digest',intent->'candidateDigest','attempts',1)
      AND NOT (p ? 'mergeSha')
      AND p->'codexScope' @> jsonb_build_object('missionId',m.id,'sourceSha',intent->'base','recipeId',intent->'recipeId','candidateDigest',intent->'candidateDigest','submitter','github:199175422','maximumCostMicrousd',0)
      AND p->'provenance'->-1 @> jsonb_build_object('outcome','SIGNED_DRAFT_VERIFIED','signatureVerified',true,'ciJobsCreated',true,'head',intent->'head','pr',intent->'pr','candidateDigest',intent->'candidateDigest')
      AND proof_at>=(p->'provenance'->-1->>'at')::timestamptz
      AND public.digital_me_is_codex_mission(m.id,m.requester,m.idempotency_key,m.status,m.version,m.payload),false)
  THEN RETURN '{"status":"stale"}'; END IF;
  INSERT INTO public.digital_me_codex_merge_receipts(mission_id,merge_sha,binding) VALUES(m.id,intent->>'mergeSha',bound);
  UPDATE public.glorifier_autopilot_missions SET status='completed',version=expected+1,next_run_at=NULL,updated_at=now_at,
    payload=(m.payload-ARRAY['lastError','nextRunAt'])||jsonb_build_object('status','completed','version',expected+1,'updatedAt',
      to_char(now_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'dispatcher',p||jsonb_build_object('phase','merged-reconciled','mergeSha',intent->'mergeSha'))
  WHERE id=m.id AND version=expected AND status='blocked';
  GET DIAGNOSTICS n=ROW_COUNT;
  IF n<>1 THEN RAISE EXCEPTION 'Codex receipt CAS not committed'; END IF;
  RETURN ack||'{"status":"recorded"}';
END
$$;
REVOKE ALL ON FUNCTION public.read_digital_me_codex_review_mission(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.finalize_digital_me_codex_merge_receipt(jsonb) FROM PUBLIC;
-- Never silently inherit elevated installation-time default grants.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_class c
    CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r',c.relowner))) a
    WHERE c.oid='public.digital_me_codex_merge_receipts'::regclass AND a.grantee<>c.relowner
  ) OR EXISTS (
    SELECT 1 FROM pg_proc p
    CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f',p.proowner))) a
    WHERE p.oid IN ('public.read_digital_me_codex_review_mission(text)'::regprocedure,
      'public.finalize_digital_me_codex_merge_receipt(jsonb)'::regprocedure) AND a.grantee<>p.proowner
  ) THEN RAISE insufficient_privilege USING MESSAGE='unexpected default privilege on Codex receipt objects'; END IF;
END
$$;
COMMIT;
