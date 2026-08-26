# Running this fork locally

Everything below runs on your own machine. No Supabase account, no
Meta app, no hosting: the whole backend is the Supabase CLI's local
stack in Docker.

## First time

```bash
npm install
supabase start          # ~3 GB of images on the first run
cp .env.local.example .env.local   # already done in this checkout
npm run dev             # http://localhost:3000
```

`supabase start` boots Postgres, Auth, Storage, Realtime and Studio,
then replays every file in `supabase/migrations/` against the fresh
database. Studio is at <http://127.0.0.1:54323>, and the mail catcher
that receives signup and reset emails is at <http://127.0.0.1:54324>.

`.env.local` in this checkout already points at that local stack. Its
Supabase keys are the CLI's fixed demo keys, so they are not secret;
`ENCRYPTION_KEY` and `AUTOMATION_CRON_SECRET` were generated for this
machine. It is gitignored, and the production values belong in a
different `.env.local` on the server.

## The local sign-in

A confirmed user already exists in the local database:

| | |
|---|---|
| email | `yogesh.kumbhat@gmail.com` |
| password | `wacrm-local-dev` |

It exists only in the local Postgres container. Making another one is
just the signup form, or:

```bash
curl -X POST http://127.0.0.1:54321/auth/v1/admin/users \
  -H "apikey: $SUPABASE_SERVICE_ROLE_KEY" \
  -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"email":"you@example.com","password":"...","email_confirm":true}'
```

## Day to day

```bash
supabase status         # URLs and keys
supabase stop           # frees the containers, keeps the data
supabase db reset       # wipe and replay every migration
npm run typecheck && npm test && npm run lint
```

## What does not work without real credentials

- **Inbound WhatsApp.** `META_APP_SECRET` is a placeholder, so
  `/api/whatsapp/webhook` rejects every POST (it verifies an
  HMAC-SHA256 signature). Sending needs a real WABA token too.
- **Template submission** talks to Meta, so `.env.local` sets
  `WHATSAPP_TEMPLATES_DRY_RUN=true` and the UI stores templates with a
  synthetic id instead.
- **The AI assistant** is bring-your-own-key: paste an OpenAI or
  Anthropic key under Settings → AI Assistant and it works locally.

Everything else — contacts, pipelines, deals, automations, flows,
broadcasts as records, the public API, team invites — runs fully
against the local stack.

## Migration 040

`supabase/migrations/040_role_grants.sql` is ours, not upstream's.
Supabase's current Postgres image no longer default-grants DML on
`public` tables to `authenticated` and `service_role`, so a fresh
database from these migrations loads the dashboard with *"permission
denied for table profiles"* and no page can read or write anything.
The migration restores those table-level grants (RLS still decides who
sees which row) and sets the default privileges so later migrations
inherit them. It is idempotent; a project that already has the grants
is unaffected.
