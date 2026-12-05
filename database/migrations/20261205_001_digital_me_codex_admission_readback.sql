BEGIN;

-- INSERT ... RETURNING and the idempotency fallback SELECT both pass SELECT RLS.
-- Reuse the existing Codex binding validation; grant no new table privileges,
-- write authority, execution grant access, or merge-receipt authority.
CREATE POLICY digital_me_codex_admission_readback
ON public.glorifier_autopilot_missions
FOR SELECT TO digital_me_admission
USING (public.digital_me_is_codex_mission(id,requester,idempotency_key,status,version,payload));

-- Existing permissive policies combine with OR. Their legacy owner/key
-- predicates alone also match Codex IDs. Keep legitimate v1 readback, but
-- require valid Codex binding for v2 so the legacy path cannot see invalid rows.
CREATE POLICY digital_me_admission_readback_shape
ON public.glorifier_autopilot_missions
AS RESTRICTIVE FOR SELECT TO digital_me_admission
USING (
  public.digital_me_is_codex_mission(id,requester,idempotency_key,status,version,payload)
  OR CASE WHEN jsonb_typeof(payload->'objective') = 'string'
      AND pg_input_is_valid(payload->>'objective','jsonb')
    THEN ((payload->>'objective')::jsonb @> '{"schemaVersion":1,"repository":"GLORIFIER7/GLORIFIER","executionAuthorized":false}'::jsonb)
      AND payload->>'title' ~ '^GitHub (plan|explain|fix|review) #[1-9][0-9]*$'
    ELSE false END
);

-- The Codex permissive policy already requires evidenceRefs to contain [],
-- but every nonempty JSON array also contains []. Only a pristine blocked
-- admission is admissible; the reader change must not accept injected evidence.
CREATE POLICY digital_me_admission_initial_evidence
ON public.glorifier_autopilot_missions
AS RESTRICTIVE FOR INSERT TO digital_me_admission
WITH CHECK (payload->'evidenceRefs' = '[]'::jsonb);

COMMIT;
