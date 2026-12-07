# WhatsApp Business App Coexistence — readiness

**Status (2026-12-03): webhook side IMPLEMENTED** — `src/lib/whatsapp/coexistence.ts`
stores phone-app echoes (as `agent`, and pauses the AI on that thread),
the one-time `history` backfill (no automations, no AI) and contact
`add`s from `smb_app_state_sync`. FotoLama's app is now a Tech Provider and
+91 92253 49113 was onboarded through the hosted Embedded Signup. The
sections below are the original readiness notes.

**2026-12-07: history is now requested, not just received.** Meta sends
contacts and chat history only after the tech provider calls
`POST /{phone_number_id}/smb_app_data` (`sync_type` `smb_app_state_sync`,
then `history`), once per number and only within 24 hours of onboarding.
Nothing called it before, so no history could ever arrive. Saving a number
in Settings → WhatsApp now fires both (`requestCoexistenceSync` in
`meta-api.ts`, step 3 of `api/whatsapp/config` POST); a refusal is logged,
not fatal, because an ordinary Cloud API number is always refused.

**Second Coexistence number: MyTripLama, +91 63608 48348** (phone number ID
`316743271521803`, WABA `307867399075592`, owned by the WANDER 'N' BELONG
portfolio). Onboarded through FotoLama's Embedded Signup, so FotoLama is its
one allowed partner and the webhook arrives at crm.fotolama.com; the shared
Supabase routes it by phone number ID to the **Mytriplama** account
(`cf50fac1-…`). The WABA is assigned to system user `Fotolama-crm`; its
never-expiring token for app `fotolama-wp-automation` is what the Mytriplama
workspace stores. Measured on the day: config `connected`, both syncs
accepted, then 321 conversations, 1,800 contacts and 1,638 messages back to
2026-06-14, still growing.

The same never-register rule below applies to this number.

## The blocker

Meta's own page for this flow —
[Onboard WhatsApp Business app users](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users/)
— states:

> "You must already be a Solution Partner or Tech Provider."

`fotolama-wp-automation` (App ID `1536454554431885`) is a standard
unpublished business app. Both the app dashboard and the WhatsApp
use-case sidebar show **"Become a Tech Provider — Start onboarding"**,
which is only offered to apps that are not one.

Without that status the Embedded Signup WABA-selection screen never
offers "connect your existing WhatsApp Business account", so a
coexistence flow built today could not be exercised. That is why this
is a document rather than a feature.

## Required webhook fields, per the same page

| Field | Carries |
|---|---|
| `history` | past messages the business sent/received before onboarding |
| `smb_app_state_sync` | the business's current and new contacts |
| `smb_message_echoes` | new messages sent **from the WhatsApp Business app** after onboarding |

Embedded Signup must additionally run **with session logging**, to
capture the asset IDs and the exchangeable token code.

🔴 These are **not** subscribed today and must not be subscribed
speculatively — a subscription to a field nothing handles means Meta
delivering events the webhook drops on the floor.

## Where each will plug in

The existing webhook is `src/app/api/whatsapp/webhook/route.ts`. It
already verifies the HMAC signature, dedupes on the WhatsApp message
id, and does its work inside `after()` so the 200 returns fast. None of
that changes.

`POST` handling switches on `change.field`. Today that is `messages`
(and `message_template_status_update`, handled in
`template-webhook.ts`). Coexistence adds three sibling branches:

- **`smb_message_echoes`** → the closest thing to existing behaviour.
  Each echo is a message the *business* sent from the phone. It should
  reuse `resolveConversationByPhone` and insert with
  `sender_type: 'agent'`, so app-sent messages appear in the CRM thread
  alongside Cloud API ones. The existing message-id dedup covers
  redelivery for free.
- **`smb_app_state_sync`** → contact upserts. Maps onto the existing
  `findOrCreateContact` path; no new table.
- **`history`** → a bulk backfill of past messages, delivered once
  after onboarding. This is the only one needing care: it can be large,
  and it must not fire automations. It should write messages with the
  automation dispatch suppressed, otherwise onboarding would replay
  months of greetings at every contact.

A `source` discriminator on `messages` would let the UI distinguish
"sent from the app" from "sent from WACRM". That column does not exist
yet and should be added with the feature, not before it.

## Meta-side checklist

### REQUIRED NOW (blocks nothing else here, but blocks production)

- **Business verification** — `Swaggersclub LLP`, submitted and in
  review. Gates the display name and lifts `TIER_250`.
- **Payment method** on the WABA. Production messaging does not bill
  without it.

### REQUIRED FOR COEXISTENCE

- **Tech Provider onboarding** for App ID `1536454554431885` — the
  "Tech Provider onboarding" item in the app's WhatsApp use-case
  sidebar. Requires business verification to have completed first.
- **App Review / Advanced Access** for `whatsapp_business_management`
  and `whatsapp_business_messaging`. Standard Access is enough for an
  app operating on its own WABA; onboarding *other* businesses through
  Embedded Signup needs Advanced.
- **App publishing.** The dashboard warns that production webhook data
  is not delivered while unpublished. Observed exception: inbound
  messages *did* arrive to the unpublished app during testing on
  2026-08-27, so treat the warning as authoritative for the
  coexistence fields rather than assuming they behave the same.
- **Subscribe** `history`, `smb_app_state_sync`, `smb_message_echoes`
  once handlers exist.

### OPTIONAL

- Meta Verified (paid) — a blue tick on Facebook/Instagram. Unrelated
  to the WhatsApp display name and does not help here.
- Official Business Account (green tick) — granted by Meta on brand
  notability, not applied for.

### NOT REQUIRED FOR OUR USE CASE

- A second Meta app, a second WABA, or a second Facebook Login
  configuration. `27712788995083265` already exists and is correctly
  scoped to `whatsapp_business_management` + `whatsapp_business_messaging`.
- A new webhook callback URL. `https://crm.fotolama.com/api/whatsapp/webhook`
  is verified and subscribed to `messages`.
- Solution Partner status. Tech Provider is the lighter of the two and
  is sufficient.

## What must never be done to this number

`+91 92253 49113` is intended to stay usable in the WhatsApp Business
app. The normal **Add phone number** / Cloud API registration flow
deregisters it from that app — that is exactly what happened on
2026-08-27 and had to be undone. No code in this repo initiates it:
`registerPhoneNumber` and `verifyPhoneNumber` in `meta-api.ts` are only
reachable from the explicit "save configuration" action, and nothing
calls them automatically.

## 2026-12-07 (later): placeholders, phone-sent files, re-requesting history

- **Inbox showed `[errors]`, `[media_placeholder]`, `[edit]`.** Those were raw Meta
  types from the history import. `src/lib/whatsapp/placeholder.ts` now gives each a
  plain label that says the original is on the phone; edits and deletes update the
  message they change. 701 stored rows were relabelled in place; the old text is in
  table `backup_msg_placeholders_20261207` (id, content_text) to undo.
- **Files the team sends from the phone** (echoes) are now downloaded into chat
  storage like a customer's, so the thread shows the photo or PDF.
- **A placeholder row is overwritten** when Meta later sends the real message for the
  same id; real text is never overwritten.
- **Settings → WhatsApp → "Request chat history again"** (owner/admin) re-asks Meta
  with the saved token and shows Meta's answer. Meta normally allows one history sync
  per number, so a refusal is expected; nothing else depends on it.
- Deployed to crm.mytriplama.com (`bbc4b83`, `e093c8e`). **crm.fotolama.com is not yet
  deployed**, and it is the instance that receives the webhooks, so the echo-file and
  placeholder-fill behaviour takes effect only after `bash crm/scripts/crm.sh deploy`
  from the photo-app repo. Request history again only after that deploy.
- `scripts/deploy.sh` rsyncs the working tree, not HEAD: the 17:45 deploy also carried
  another session's uncommitted AI-tagging work (`src/lib/ai/contact-tags.ts`,
  `auto-reply.ts`, a webhook hunk). Inert there, since that instance receives no webhooks.
