\set ON_ERROR_STOP on
-- Disable the receipt verifier without deleting its ledger or changing missions.
-- Use psql, as the mission-table owner, after pausing and draining the verifier.
-- Leave any in-flight writes and all committed evidence intact. Re-enabling the
-- receipt APIs later requires a separately reviewed restoration, not rerunning
-- the original CREATE TABLE migration.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '15s';
DO $$
BEGIN
  IF current_user IS DISTINCT FROM (SELECT pg_get_userbyid(relowner) FROM pg_class
    WHERE oid='public.glorifier_autopilot_missions'::regclass)
  THEN RAISE insufficient_privilege USING MESSAGE='receipt rollback requires the mission owner'; END IF;
END
$$;
DROP FUNCTION IF EXISTS public.finalize_digital_me_codex_merge_receipt(jsonb) RESTRICT;
DROP FUNCTION IF EXISTS public.read_digital_me_codex_review_mission(text) RESTRICT;
COMMIT;
