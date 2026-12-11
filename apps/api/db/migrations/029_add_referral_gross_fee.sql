-- lf:migration safe
-- Store the realized owner fee from the matching PlayerApplied event.
ALTER TABLE referral_credits ADD COLUMN IF NOT EXISTS gross_fee BIGINT;
