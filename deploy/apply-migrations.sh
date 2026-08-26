#!/bin/sh
# Replay wacrm's SQL migrations against the self-hosted Supabase Postgres.
#
# Runs ON THE SERVER, as root:  sh apply-migrations.sh <dir-with-*.sql>
#
# Idempotent: each file is recorded in supabase_migrations.schema_migrations
# (the same table the Supabase CLI uses), and an already-recorded version is
# skipped. A file that fails stops the run — nothing after it is applied and
# nothing is recorded for it.
set -e

SRC=${1:-/tmp/wacrm-migrations}
DIR=${SUPABASE_DIR:-/opt/wacrm-supabase}
DB=supabase-db

psql() { docker exec -i "$DB" psql -U postgres -d postgres -v ON_ERROR_STOP=1 "$@"; }

psql -q -c "create schema if not exists supabase_migrations;
            create table if not exists supabase_migrations.schema_migrations (
              version text primary key, name text, statements text[]);" >/dev/null

applied=0; skipped=0
for f in "$SRC"/*.sql; do
  base=$(basename "$f" .sql)
  version=${base%%_*}
  name=${base#*_}
  have=$(psql -tAc "select 1 from supabase_migrations.schema_migrations where version='$version'")
  if [ "$have" = "1" ]; then
    skipped=$((skipped + 1))
    continue
  fi
  printf '  applying %s\n' "$base"
  psql -q < "$f" > /dev/null
  psql -q -c "insert into supabase_migrations.schema_migrations(version,name)
              values ('$version','$name') on conflict (version) do nothing;" > /dev/null
  applied=$((applied + 1))
done

printf '==> %d applied, %d already present\n' "$applied" "$skipped"
psql -c "select count(*) as tables from information_schema.tables where table_schema='public';"
