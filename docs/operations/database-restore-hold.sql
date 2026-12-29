-- Run this on a database that was just restored from a backup, before any GLORIFIER server or
-- Worker connects to it. See DATABASE-RESTORE-RUNBOOK.md. It is safe to run twice.
--
-- A backup remembers work as it stood when the backup was taken. Some of that work has been
-- finished since, with effects outside the database, so it must not start again by itself.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- Queued and running missions wait for a person, as after a lost lease.
UPDATE public.glorifier_autopilot_missions
SET status = 'reconciliation-required',
    version = version + 1,
    next_run_at = NULL,
    lease_owner = NULL,
    lease_expires_at = NULL,
    updated_at = statement_timestamp(),
    payload = payload || jsonb_build_object(
      'status', 'reconciliation-required',
      'version', version + 1,
      'nextRunAt', NULL,
      'leaseOwner', NULL,
      'leaseExpiresAt', NULL,
      'updatedAt', statement_timestamp(),
      'lastError', 'Restored from a backup; check what this mission did after the backup before any retry.',
      'steps', COALESCE((
        SELECT jsonb_agg(
          CASE WHEN step->>'status' = 'running'
            THEN jsonb_set(step, '{status}', '"reconciliation-required"'::jsonb)
            ELSE step
          END ORDER BY position)
        FROM jsonb_array_elements(COALESCE(payload->'steps', '[]'::jsonb)) WITH ORDINALITY AS listed(step, position)
      ), '[]'::jsonb)
    )
WHERE status IN ('queued', 'planning', 'executing');

-- A permission that was used after the backup would count as unused again. The owner issues new
-- ones where they are still wanted.
DO $$
BEGIN
  IF to_regclass('public.digital_me_dispatcher_grants') IS NOT NULL THEN
    UPDATE public.digital_me_dispatcher_grants SET revoked_at = statement_timestamp()
    WHERE revoked_at IS NULL AND expires_at > statement_timestamp();
  END IF;
  IF to_regclass('public.digital_me_standing_repair_policy') IS NOT NULL THEN
    UPDATE public.digital_me_standing_repair_policy SET revoked_at = statement_timestamp()
    WHERE revoked_at IS NULL AND expires_at > statement_timestamp();
  END IF;
END
$$;

COMMIT;
