-- 041_push_subscriptions
--
-- Web Push subscriptions, so an inbound WhatsApp message can reach a
-- phone that does not have the app open.
--
-- Why this table exists at all: moving a number onto the Cloud API
-- takes it off the WhatsApp Business app, which is where the business
-- used to get its notifications. Without push, "a customer messaged
-- you" is only visible to someone already staring at the Inbox tab.
--
-- One row per BROWSER, not per user: a person with a phone and a
-- laptop has two, and each has its own endpoint and keys. `endpoint`
-- is the natural key — the push service mints it, it is globally
-- unique, and re-subscribing the same browser must update rather than
-- duplicate, or every message fires N notifications on one device.

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  -- Tenancy. Notifications fan out per ACCOUNT, so a teammate added to
  -- the account starts receiving them without any further wiring.
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  -- Whose browser this is. Drives "notify everyone except the sender"
  -- and lets a user revoke their own devices.
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  -- The push service's URL for this browser. Not a secret, but it IS a
  -- capability: anyone holding it plus our VAPID key can push to that
  -- device, which is why RLS below never exposes another user's rows.
  endpoint TEXT NOT NULL,
  -- The browser's public key + auth secret for payload encryption.
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  -- Purely so a human can tell "iPhone" from "work laptop" when
  -- revoking one. Never parsed.
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Bumped on every successful delivery. A subscription that has not
  -- been used in months is almost certainly a dead browser profile.
  last_used_at TIMESTAMPTZ
);

-- Re-subscribing the same browser must UPDATE, not duplicate. Without
-- this the fan-out multiplies: one message, five identical buzzes.
CREATE UNIQUE INDEX IF NOT EXISTS idx_push_subscriptions_endpoint
  ON push_subscriptions(endpoint);

-- The fan-out query is "every subscription for this account".
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_account
  ON push_subscriptions(account_id);

ALTER TABLE push_subscriptions ENABLE ROW LEVEL SECURITY;

-- A user manages only their OWN devices. Deliberately narrower than
-- the account-wide policies elsewhere: there is no reason for one
-- teammate to enumerate or delete another's push endpoints, and an
-- endpoint is a capability to buzz someone's phone.
DROP POLICY IF EXISTS "Users manage own push subscriptions" ON push_subscriptions;
CREATE POLICY "Users manage own push subscriptions" ON push_subscriptions
  FOR ALL USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

-- The fan-out itself runs as service_role from the webhook handler,
-- which bypasses RLS; it is scoped by account_id in the query.

GRANT SELECT, INSERT, UPDATE, DELETE ON push_subscriptions
  TO authenticated, service_role;
