#!/bin/sh
# Nightly dump of the self-hosted Supabase database.
#
# Self-hosting means nobody else is taking backups. This writes a
# compressed pg_dumpall to /var/backups/wacrm and keeps 7 days.
# Roles are included, so a restore can rebuild anon/authenticated/
# service_role as well as the data.
#
# Installed at /usr/local/bin/wacrm-backup.sh, run nightly by
# /etc/cron.d/wacrm.
#
# Restore (destructive, read it twice):
#   gunzip -c /var/backups/wacrm/wacrm-YYYY-MM-DD.sql.gz \
#     | docker exec -i supabase-db psql -U postgres -d postgres
set -e
DEST=${DEST:-/var/backups/wacrm}
KEEP=${KEEP:-7}
mkdir -p "$DEST"
out="$DEST/wacrm-$(date -u +%Y-%m-%d).sql.gz"
docker exec supabase-db pg_dumpall -U postgres --clean --if-exists | gzip -9 > "$out.part"
mv "$out.part" "$out"
find "$DEST" -name 'wacrm-*.sql.gz' -mtime "+$KEEP" -delete
ls -la "$out"
