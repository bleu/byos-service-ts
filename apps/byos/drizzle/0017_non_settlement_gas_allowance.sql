ALTER TABLE settlement_attempts ADD COLUMN auction_gas_price TEXT;
--> statement-breakpoint
ALTER TABLE settlement_attempts DROP CONSTRAINT settlement_attempt_eligibility;
ALTER TABLE settlement_attempts ADD CONSTRAINT settlement_attempt_eligibility CHECK (
 status <> 'eligible' OR (
  started_at IS NOT NULL AND abandoned_at IS NOT NULL
  AND abandonment_kind IS NOT NULL AND abandonment_kind IN ('cancelled', 'expired', 'fail')
  AND amount IS NOT NULL AND penalty_cap IS NOT NULL AND outcome IS NULL
  AND amount::numeric > 0
  AND CASE policy_version
   WHEN 'confirmed-abandonment-v1' THEN amount::numeric = trunc(penalty_cap::numeric / 10)
   WHEN 'confirmed-abandonment-v2' THEN auction_gas_price IS NOT NULL
    AND auction_gas_price ~ '^[0-9]+$' AND penalty_cap ~ '^[0-9]+$'
    AND amount::numeric = penalty_cap::numeric + 25000 * auction_gas_price::numeric
   ELSE false
  END
 )
);
