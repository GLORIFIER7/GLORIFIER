-- Revert an empty installation only. Run as the mission-table owner after
-- stopping the verifier. A nonempty ledger requires a separately reviewed
-- retirement plan; never discard durable receipts or undo completed missions.
BEGIN;
SET LOCAL lock_timeout = '3s';
DO $$
BEGIN
  IF current_user IS DISTINCT FROM (SELECT pg_get_userbyid(relowner) FROM pg_class
    WHERE oid='public.glorifier_autopilot_missions'::regclass)
  THEN RAISE insufficient_privilege USING MESSAGE='receipt rollback requires the mission owner'; END IF;
END
$$;
DROP FUNCTION public.finalize_digital_me_codex_merge_receipt(jsonb) RESTRICT;
DROP FUNCTION public.read_digital_me_codex_review_mission(text) RESTRICT;
LOCK TABLE public.digital_me_codex_merge_receipts IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.digital_me_codex_merge_receipts)
  THEN RAISE EXCEPTION 'receipt ledger is nonempty; preserve all receipt evidence'; END IF;
END
$$;
DROP TABLE public.digital_me_codex_merge_receipts RESTRICT;
COMMIT;
