# Push notifications

Inbound WhatsApp messages notify every browser that has opted in, so
nobody has to keep the Inbox tab open.

## Why it exists

A number on the Cloud API is no longer usable in the WhatsApp Business
app — that is a platform constraint, not a setting. Whatever the
business used for notifications before the migration stops working, and
without push the only way to learn a customer wrote in is to be looking
at the Inbox already. For a sales line that is not workable, so this is
part of the cost of moving a number, not an optional extra.

## Setting it up

Generate keys **once per instance** and put them in the server `.env`:

```bash
npx web-push generate-vapid-keys
```

```
NEXT_PUBLIC_VAPID_PUBLIC_KEY=…
VAPID_PRIVATE_KEY=…
VAPID_SUBJECT=mailto:you@example.com
```

Then **redeploy** — the public key is `NEXT_PUBLIC_` and compiled into
the bundle, so a restart will not pick it up.

With no keys set the feature is invisible: the toggle hides itself and
`sendPushToAccount` early-exits. Nothing changes for an instance that
never configures it.

🔴 **The keys are an identity, not a rotatable secret.** Every
subscription is bound to the public key it was created with. Replacing
them silently stops every subscribed device from receiving anything
until each one re-enables. Generate once and back them up.

## Turning it on as a user

**/notifications** → *Turn on*. The button asks the browser for
permission, registers `/sw.js`, subscribes, and stores the endpoint.

**On iPhone there is an extra step, and it is not optional.** iOS
exposes Web Push only to a site installed to the Home Screen: open the
site in Safari → Share → **Add to Home Screen**, then open it from that
icon. In a normal Safari tab the permission prompt never appears, which
is why the toggle detects this case and says so rather than showing a
button that cannot work.

Android and desktop Chrome/Edge/Firefox need no install — though
installing gives a nicer window.

## How it behaves

- One row per **browser**, not per user — a phone and a laptop are two
  subscriptions, keyed on the push service's `endpoint`. Re-subscribing
  upserts, because insert-only would buzz one device N times.
- Notifications are **tagged by conversation**, so six lines from one
  customer replace each other on the lock screen instead of stacking.
- Tapping focuses an already-open tab and navigates it to
  `/inbox?c=<id>` rather than opening a new window each time.
- `TTL: 600` — a lock-screen alert about a message from an hour ago is
  worse than none, so the push service drops rather than queues.
- Dead subscriptions (404/410) are **pruned on the failing send**. Any
  other status is treated as transient and the row is kept, so a push
  service having a bad minute does not unsubscribe a working phone.

## What it is not

`public/sw.js` handles push and nothing else. It is deliberately not a
caching or offline worker: a CRM showing a stale cached inbox is worse
than one that says it is offline, and an install-time precache is a
whole class of "why am I seeing an old build" bugs.

## Failure modes worth knowing

| Symptom | Cause |
|---|---|
| Toggle absent | no VAPID keys on this instance |
| "add to Home Screen first" | iPhone, Safari tab rather than an installed PWA |
| "Blocked for this site" | permission denied earlier; must be re-allowed in browser site settings |
| Enabled but nothing arrives | keys changed since subscribing — re-enable on each device |
| Notification with a blank body | a media type with no label; falls back to "New message" |
