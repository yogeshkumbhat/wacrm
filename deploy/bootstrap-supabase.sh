#!/bin/sh
# Stand up (or repair) the self-hosted Supabase stack that backs wacrm.
#
# Runs ON THE SERVER, as root. Idempotent: an existing install is left
# alone apart from the .env values this script owns.
#
#   sh bootstrap-supabase.sh
#
# The stack lives in /opt/wacrm-supabase, pinned to a Supabase
# self-hosted release tag. Only the services wacrm actually uses are
# started -- edge functions, Supavisor and the log pipeline are left
# out, because this box has 16 GB shared with several other tenants.
set -e

DIR=${SUPABASE_DIR:-/opt/wacrm-supabase}
TAG=${SUPABASE_TAG:-self-hosted/v0.8.0}
PUBLIC_URL=${PUBLIC_URL:-https://crm.mytriplama.com}
GW_PORT=${GW_PORT:-8100}

# Everything wacrm needs. imgproxy is pulled in by storage's depends_on.
SERVICES="db auth rest realtime storage meta studio api-gw"

log() { printf '==> %s\n' "$*"; }

if [ ! -f "$DIR/docker-compose.yml" ]; then
  log "fetching supabase $TAG"
  tmp=$(mktemp -d)
  git clone --quiet --depth 1 --filter=blob:none --sparse -b "$TAG" \
    https://github.com/supabase/supabase.git "$tmp/src"
  (cd "$tmp/src" && git sparse-checkout set docker >/dev/null)
  mkdir -p "$DIR"
  cp -R "$tmp/src/docker/." "$DIR/"
  rm -rf "$tmp" "$DIR/tests" "$DIR/dev"
  printf '%s\n' "$TAG" > "$DIR/.supabase-version"
  cp "$DIR/.env.example" "$DIR/.env"
  log "generating secrets"
  (cd "$DIR" && sh utils/generate-keys.sh --update-env >/dev/null && rm -f .env.old)
fi

cd "$DIR"

set_env() {
  key=$1; val=$2
  if grep -q "^${key}=" .env; then
    # `|` is not in any value we set, so it is safe as the delimiter.
    sed -i "s|^${key}=.*$|${key}=${val}|" .env
  else
    printf '%s=%s\n' "$key" "$val" >> .env
  fi
}

log "writing wacrm's settings into .env"
# Public identity. The app and the Supabase API share one hostname:
# Apache serves the app at / and proxies /supabase/* to this gateway.
set_env SUPABASE_PUBLIC_URL "$PUBLIC_URL/supabase"
set_env API_EXTERNAL_URL    "$PUBLIC_URL/supabase/auth/v1"
set_env SITE_URL            "$PUBLIC_URL"
set_env ADDITIONAL_REDIRECT_URLS "$PUBLIC_URL/**"

# The gateway is bound to loopback by the override; 8000 is taken on
# this box by another tenant.
set_env API_GW_HTTP_PORT "$GW_PORT"
set_env KONG_HTTP_PORT   "$GW_PORT"
set_env KONG_HTTPS_PORT  "$((GW_PORT + 443))"

# No SMTP is wired up, so confirm signups on the spot instead of
# mailing a link nobody receives. Phone auth is off: wacrm identifies
# people by WhatsApp number in its own tables, not through GoTrue.
set_env ENABLE_EMAIL_AUTOCONFIRM true
set_env ENABLE_PHONE_SIGNUP      false
set_env ENABLE_PHONE_AUTOCONFIRM false

set_env STUDIO_DEFAULT_ORGANIZATION MyTripLama
set_env STUDIO_DEFAULT_PROJECT      wacrm

# Layer our override on top of the stock compose file.
set_env COMPOSE_FILE 'docker-compose.yml:docker-compose.wacrm.yml'

cat > docker-compose.wacrm.yml <<'OVERRIDE'
# wacrm's changes to the stock self-hosted stack.
#
# 1. The gateway listens on loopback only. Apache terminates TLS for
#    crm.mytriplama.com and proxies /supabase/* here; nothing about
#    this stack should be reachable from the internet directly.
# 2. Memory caps, because this box has no headroom to give and runs
#    other people's sites.
services:
  api-gw:
    ports: !override
      - '127.0.0.1:${API_GW_HTTP_PORT:-8100}:8000/tcp'
  db:
    mem_limit: 1g
  realtime:
    mem_limit: 384m
  studio:
    mem_limit: 384m
  storage:
    mem_limit: 256m
  auth:
    mem_limit: 192m
  rest:
    mem_limit: 192m
  meta:
    mem_limit: 192m
OVERRIDE

log "starting: $SERVICES"
# shellcheck disable=SC2086
docker compose up -d --wait $SERVICES

log "up"
docker compose ps --format '{{.Service}}\t{{.State}}\t{{.Status}}'
