BEGIN;

-- Removes only the readback policies introduced by the corresponding migration.
-- Roll back before removing the standing-scope matcher on which they depend.
DROP POLICY IF EXISTS digital_me_admission_initial_evidence ON public.glorifier_autopilot_missions;
DROP POLICY IF EXISTS digital_me_admission_readback_shape ON public.glorifier_autopilot_missions;
DROP POLICY IF EXISTS digital_me_codex_admission_readback ON public.glorifier_autopilot_missions;

COMMIT;
