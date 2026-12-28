-- Test-only reconstruction of the ledger roles and the policies that were created by
-- hand in production before migration 20261127_002. The dispatcher WITH CHECK text is
-- the exact baseline that migration asserts; the other policies are inferred from the
-- preflight and admission contracts. This is not evidence of the live catalog.
CREATE ROLE glorifier_worker_app_rw NOLOGIN;
CREATE ROLE digital_me_dispatcher NOLOGIN;
\getenv dispatcher_password DM_DISPATCHER_PASSWORD
\getenv admission_password DM_ADMISSION_PASSWORD
CREATE ROLE digital_me_dispatcher_login LOGIN PASSWORD :'dispatcher_password' IN ROLE digital_me_dispatcher;
CREATE ROLE digital_me_admission LOGIN PASSWORD :'admission_password';
\unset dispatcher_password
\unset admission_password
\ir ../../database/migrations/20261115_001_glorifier_autopilot_missions.sql
GRANT SELECT ON public.glorifier_autopilot_missions TO digital_me_dispatcher, digital_me_admission;
GRANT INSERT ON public.glorifier_autopilot_missions TO digital_me_admission;
GRANT UPDATE (status, version, payload, next_run_at, lease_owner, lease_expires_at, updated_at)
  ON public.glorifier_autopilot_missions TO digital_me_dispatcher;
CREATE POLICY digital_me_dispatcher_scope ON public.glorifier_autopilot_missions
FOR ALL TO digital_me_dispatcher
USING (requester = 'github:32674233' AND id ~ '^mission-coding-[a-f0-9]{64}$' AND payload->>'title' = 'GitHub fix #471')
WITH CHECK (requester = 'github:32674233' AND id ~ '^mission-coding-[a-f0-9]{64}$'
  AND idempotency_key ~ '^github:GLORIFIER7/GLORIFIER:comment:[1-9][0-9]{0,15}$' AND payload->>'title' = 'GitHub fix #471'
  AND payload->>'id' = id AND payload->>'requester' = requester AND payload->>'idempotencyKey' = idempotency_key
  AND payload->>'status' = status AND payload->>'version' = version::text
  AND status = ANY (ARRAY['blocked','failed','completed','reconciliation-required']));
CREATE POLICY digital_me_admission_scope ON public.glorifier_autopilot_missions
FOR ALL TO digital_me_admission
USING (requester = 'github:32674233' AND id ~ '^mission-coding-[a-f0-9]{64}$')
WITH CHECK (requester = 'github:32674233' AND id ~ '^mission-coding-[a-f0-9]{64}$' AND status = 'blocked' AND version = 1);
\ir ../../database/migrations/20261127_001_digital_me_dispatcher_grants.sql
GRANT glorifier_dispatcher_grant_reader TO digital_me_dispatcher;
\ir ../../database/migrations/20261127_002_digital_me_dispatcher_claim_policy.sql
\ir ../../database/migrations/20261203_001_digital_me_standing_repair_policy.sql
\ir ../../database/migrations/20261204_001_digital_me_codex_standing_scope.sql
\ir ../../database/migrations/20261205_001_digital_me_codex_admission_readback.sql
