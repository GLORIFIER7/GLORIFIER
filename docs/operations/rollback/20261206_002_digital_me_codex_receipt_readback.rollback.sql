BEGIN;
SET LOCAL lock_timeout = '3s';
-- Remove only the new read API; never touch missions or durable receipts.
DROP FUNCTION IF EXISTS public.read_digital_me_codex_merge_receipt(jsonb);
COMMIT;
