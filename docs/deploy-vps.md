# wacrm on the VPS

Live at **https://crm.mytriplama.com**, on the same 16 GB / 4 vCPU box
that runs the travel site, a photo app, a few trading sites and an
Instagram bot. Both the app and its Supabase live there; nothing is on
a managed service.

## The shape of it

```
                  crm.mytriplama.com  (Let's Encrypt, Apache)
                             │
        ┌────────────────────┴────────────────────┐
        │ /                                       │ /supabase/*
        ▼                                         ▼
  pm2 "wacrm-web"                        Envoy gateway 127.0.0.1:8100
  127.0.0.1:3200                                  │
  /var/www/wacrm/.next/standalone       ┌─────────┴──────────┐
                                        ▼                    ▼
                              auth · rest · realtime · storage · meta · studio
                                        │
                                        ▼
                              Postgres 17  (docker, /opt/wacrm-supabase)
```

One hostname on purpose. The browser's Supabase client talks to
`https://crm.mytriplama.com/supabase`, which is same-origin, so there
is no CORS to configure and one certificate covers everything. The
Supabase containers bind to loopback only; the internet reaches them
solely through Apache.

| | |
|---|---|
| app | `/var/www/wacrm`, pm2 `wacrm-web`, port 3200, `max_memory_restart: 512M` |
| supabase | `/opt/wacrm-supabase` (pinned to `self-hosted/v0.8.0`), gateway on 8100 |
| vhost | `/etc/apache2/sites-available/crm.mytriplama.com.conf` (both :80 and :443) |
| app secrets | `/var/www/wacrm/.env` — never in git, never synced by a deploy |
| supabase secrets | `/opt/wacrm-supabase/.env` — same |
| backups | nightly `pg_dumpall` to `/var/backups/wacrm`, 7 kept |
| scheduler | `/etc/cron.d/wacrm` pings the automation and flow cron routes every minute |

## Commands

```bash
bash scripts/vps.sh --status          # containers + pm2 + memory
bash scripts/vps.sh --logs            # pm2 logs for the app
bash scripts/vps.sh --supabase-logs   # docker compose logs
bash scripts/deploy.sh                # PLAN ONLY
bash scripts/deploy.sh --yes          # rsync, npm ci, build, pm2 reload, verify
bash scripts/deploy.sh --restart      # just bounce pm2
```

Migrations are not part of a deploy. To apply new ones:

```bash
bash scripts/vps.sh --put supabase/migrations /tmp/wacrm-migrations
bash scripts/vps.sh --put deploy/apply-migrations.sh /tmp/apply-migrations.sh
bash scripts/vps.sh --sudo 'sh /tmp/apply-migrations.sh /tmp/wacrm-migrations'
```

It records each file in `supabase_migrations.schema_migrations`, skips
what is already there, and stops on the first failure.

## Things that will bite

- **`NEXT_PUBLIC_*` is compiled in, not read at runtime.** Changing the
  Supabase URL or anon key in `/var/www/wacrm/.env` needs a full
  redeploy; a `pm2 restart` will not pick it up. Everything else
  (service-role key, `ENCRYPTION_KEY`, `META_APP_SECRET`) is runtime,
  so a restart is enough.
- **The box has no headroom.** It ran with ~2 GB free and *no swap*
  before this; an 8 GB swapfile was added (`/swapfile`, swappiness 10)
  and the Supabase containers carry `mem_limit`s. Edge Functions,
  Supavisor and the Logflare pipeline are deliberately not started.
  Adding them back is how you get the OOM killer to visit the travel
  site.
- **Never restart Apache or MySQL to fix this app** — other tenants sit
  behind both. `systemctl reload apache2` for a vhost change is fine;
  for the app itself, restart its pm2 process.
- **Public sign-up is open**, because that is how upstream's invite
  flow works: an invited teammate lands on `/join/<token>` and creates
  their login through `/signup`. A stranger who signs up gets their own
  empty, RLS-isolated account and cannot see yours. To close it,
  set `DISABLE_SIGNUP=true` in `/opt/wacrm-supabase/.env` and
  `sh run.sh restart auth` — then teammates have to be created by hand
  through the GoTrue admin API.
- **No SMTP is wired up.** `ENABLE_EMAIL_AUTOCONFIRM=true`, so sign-up
  works without a confirmation mail, but "forgot password" sends
  nothing. Point `SMTP_*` in `/opt/wacrm-supabase/.env` at a real
  mailbox when that matters.
- **Deleting a Supabase user 500s** if they own an account row:
  `accounts.owner_user_id` has no cascade. Delete the account first.

## Still owed

- **The Meta app secret.** `/var/www/wacrm/.env` has
  `META_APP_SECRET=replace-with-meta-app-secret`, so
  `/api/whatsapp/webhook` rejects every inbound POST. Real WhatsApp
  traffic needs a Meta app, a WhatsApp Business account, and the webhook
  pointed at `https://crm.mytriplama.com/api/whatsapp/webhook`. The
  access token and phone number id are entered in the app under
  Settings → WhatsApp, not in `.env`.

## Restoring the database

```bash
bash scripts/vps.sh --sudo 'gunzip -c /var/backups/wacrm/wacrm-YYYY-MM-DD.sql.gz \
  | docker exec -i supabase-db psql -U postgres -d postgres'
```

Destructive: the dump is taken with `--clean --if-exists`, so it drops
what it replaces.
