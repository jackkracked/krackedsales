-- Custom retainers (management_option = 'retainer'): how many payments before billing stops.
-- NULL = runs until cancelled. Additive and nullable: every existing row is unaffected.
-- ORDER: apply this BEFORE deploying the code, which names the column in every proposal query.
-- Rolling back: revert the code first, then (only if no retainer uses it):
-- ALTER TABLE proposals DROP COLUMN term_payments;
ALTER TABLE proposals ADD COLUMN IF NOT EXISTS term_payments integer;
