# Standing GEAS repair authorization

The standing policy applies to the reviewed `dispatcher-receipt-limit` recipe on owner-authenticated repair missions for issue #471. It binds each effective grant to an eligible mission, its source snapshot, and the active policy generation. The existing dispatcher verifies signed current `main`, tests the deterministic candidate, checks the lease and grant again before publication, and publishes only a signed draft. Independent approval and required checks remain part of the protected merge path.

Apply `database/migrations/20261203_001_digital_me_standing_repair_policy.sql` as the schema owner after merging the matching application and reconciliation code through protected review. The migration starts with an empty policy table. Use the existing $0 runtime gates and run the dispatcher credential preflight before activating the policy.

After approving the duration, the schema owner can issue a standing policy once for a period of up to 30 days. For example, this grants seven days to newly admitted eligible missions.

```sql
INSERT INTO public.digital_me_standing_repair_policy (generation, starts_at, expires_at)
VALUES (replace(gen_random_uuid()::text, '-', ''), statement_timestamp(),
        statement_timestamp() + interval '7 days')
RETURNING generation, starts_at, expires_at;
```

Revocation takes effect on the next grant lookup, including the lease and publication fence checks.

```sql
UPDATE public.digital_me_standing_repair_policy
SET revoked_at = statement_timestamp()
WHERE singleton AND revoked_at IS NULL
RETURNING generation, revoked_at;
```

If the owner authorizes a new policy period after expiry or revocation, replace the singleton with a new generation and time window in one schema-owner transaction. Keep the prior generation on historical receipts. A mission-specific grant takes precedence, and an expired or revoked mission-specific grant prevents standing fallback for that mission and base. The dispatcher credential has only the existing grant reader function and cannot read or modify the policy table.
