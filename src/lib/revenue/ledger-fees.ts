/** One source of truth for both payment lookups and ledger readers. */
const VERIFIED_LIVE = `(amount_minor BETWEEN 0 AND 9007199254740991
  AND TRIM(user_reference) <> '' AND TRIM(provider_transaction_id) <> ''
  AND metadata->>'environment'='live' AND metadata->'verified'='true'::jsonb)`;

export const LIVE_PAYPAL_CAPTURE = `(provider='paypal' AND status='paid' AND ${VERIFIED_LIVE}
  AND event_id=('paypal:capture:' || provider_transaction_id)
  AND metadata->>'evidence'='paypal-completed-capture')`;

// Leave historical credits in place for reconciliation. An uncertain debit
// must still reduce the balance even if its associated payment is on hold.
export const ACCOUNTED_LEDGER_ENTRY = `(provider <> 'github-bounty-settlement'
  AND (status <> 'paid' OR ${LIVE_PAYPAL_CAPTURE} OR (provider <> 'paypal' AND ${VERIFIED_LIVE})))`;

// Historical DDL did not constrain the sign. Never subtract a negative debit.
// Cast before ABS so even the minimum bigint cannot wrap around.
export const DEBIT_MINOR = `ABS(CAST(amount_minor AS NUMERIC))`;

// A string, negative, fractional or out-of-range fee is never spendable evidence.
// CASE protects the cast for malformed historical JSON.
export const VALID_FEE_MINOR = `CASE WHEN jsonb_typeof(metadata->'feeMinor')='number' THEN
  CASE WHEN CAST(metadata->>'feeMinor' AS NUMERIC) BETWEEN 0 AND amount_minor
        AND CAST(metadata->>'feeMinor' AS NUMERIC) = TRUNC(CAST(metadata->>'feeMinor' AS NUMERIC))
    THEN CAST(CAST(metadata->>'feeMinor' AS NUMERIC) AS BIGINT) END END`;

export const LEDGER_FEES_MINOR = `COALESCE(SUM(CASE
  WHEN status='paid' THEN ${VALID_FEE_MINOR}
  WHEN status IN ('refunded','disputed') AND ${VERIFIED_LIVE}
    AND (provider <> 'paypal' OR (metadata->>'evidence'='paypal-confirmed-webhook'
      AND TRIM(metadata->>'captureId') <> '' AND event_id=('paypal:refund:' || provider_transaction_id)))
    THEN -(${VALID_FEE_MINOR})
  ELSE 0 END),0)::bigint`;

/** Withhold the whole receipt until the fee is established, including an explicit zero. */
export const UNKNOWN_PAID_FEES_MINOR = `COALESCE(SUM(CASE WHEN status='paid' AND (${VALID_FEE_MINOR}) IS NULL
  THEN amount_minor ELSE 0 END),0)::bigint`;
