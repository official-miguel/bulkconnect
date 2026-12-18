-- An M-Pesa code is one payment: it may be credited only once on the whole platform, unless that credit was
-- reversed (a 'debit' admin action on the same account carrying the same payment_ref), e.g. after crediting
-- the wrong customer. The rule is checked in the credit route under a per-code advisory lock; this index makes
-- the lookup fast. (Free-credit references stay unique per customer, via admin_actions_payment_ref_uniq from 004.)
CREATE INDEX admin_actions_payment_ref_idx ON admin_actions(payment_ref) WHERE payment_ref IS NOT NULL;
