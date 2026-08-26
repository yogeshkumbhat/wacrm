#!/bin/sh
# Drain wacrm's scheduled work. Nothing inside the app is scheduled:
# automation Wait steps and flow timers only advance when something
# pings these two endpoints, which answer 503 unless the shared secret
# matches AUTOMATION_CRON_SECRET.
#
# Installed at /usr/local/bin/wacrm-cron.sh, run every minute by
# /etc/cron.d/wacrm. The secret is read from the app's .env so it lives
# in exactly one place.
set -e
ENV_FILE=${ENV_FILE:-/var/www/wacrm/.env}
PORT=${PORT:-3200}
SECRET=$(grep '^AUTOMATION_CRON_SECRET=' "$ENV_FILE" | cut -d= -f2-)
[ -n "$SECRET" ] || exit 0
for path in automations flows; do
  curl -fsS -m 30 -H "x-cron-secret: $SECRET" \
    "http://127.0.0.1:$PORT/api/$path/cron" >/dev/null 2>&1 || true
done
