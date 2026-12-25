-- ============================================================
-- META LEAD FORMS
--
-- One row per form submission from a Facebook / Instagram lead ad.
-- `leadgen_id` is Meta's own id and the primary key: Meta delivers a
-- webhook at least once, so this is what stops a retry creating a
-- second card. `deal_id` stays NULL until the card exists, which is how
-- a half-finished delivery is recognised and picked up again.
-- ============================================================
CREATE TABLE IF NOT EXISTS meta_lead_submissions (
  leadgen_id TEXT PRIMARY KEY,
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  form_id TEXT,
  ad_id TEXT,
  answers JSONB,
  contact_id UUID REFERENCES contacts(id) ON DELETE SET NULL,
  deal_id UUID REFERENCES deals(id) ON DELETE SET NULL,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_meta_lead_submissions_account
  ON meta_lead_submissions(account_id, created_at DESC);

ALTER TABLE meta_lead_submissions ENABLE ROW LEVEL SECURITY;

-- Members read; only the service role (the webhook) writes.
DROP POLICY IF EXISTS meta_lead_submissions_select ON meta_lead_submissions;
CREATE POLICY meta_lead_submissions_select ON meta_lead_submissions
  FOR SELECT USING (is_account_member(account_id));
