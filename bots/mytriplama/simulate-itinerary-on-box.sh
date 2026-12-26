#!/usr/bin/env bash
# Run simulate-itinerary.ts ON THE SERVER with the live account's own AI key (never printed
# or copied out), against the STAGING site. PDFs land in the shared uploads/itineraries.
#
#   bash bots/mytriplama/simulate-itinerary-on-box.sh [case-name-filter]
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ACCOUNT=cf50fac1-32b4-4e81-803a-e722328a12ce
FILTER="${1:-}"
[[ "$FILTER" =~ ^[A-Za-z0-9\ ,_-]*$ ]] || { echo "filter: letters, digits, spaces, commas, - and _ only" >&2; exit 2; }
# SIM_MODEL=claude-haiku-5-5 bash … tries another model with the same key.
[[ "${SIM_MODEL:-}" =~ ^[A-Za-z0-9._-]*$ ]] || { echo "bad SIM_MODEL" >&2; exit 2; }
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
# A private folder with a random name on the server: root runs code from it, so nobody else
# may be able to guess or write it.
BOX="$(bash "$ROOT/scripts/vps.sh" 'mktemp -d /tmp/wsim.XXXXXXXXXX')"
[[ "$BOX" =~ ^/tmp/wsim\.[A-Za-z0-9]{10}$ ]] || { echo "no folder on the server: $BOX" >&2; exit 1; }
COPYFILE_DISABLE=1 tar -C "$ROOT" -cf "$STAGE/src.tar" src bots/mytriplama tsconfig.json package.json
cat > "$STAGE/run.sh" <<RUN
set -e
trap 'rm -rf $BOX' EXIT
D=$BOX/run; mkdir \$D; tar -C \$D -xf $BOX/src.tar 2>/dev/null
ln -s /var/www/wacrm-fotolama/node_modules \$D/node_modules
export ENCRYPTION_KEY="\$(grep '^ENCRYPTION_KEY=' /var/www/wacrm-fotolama/.env | cut -d= -f2- | tr -d '"')"
export SIM_ENCRYPTED_KEY="\$(docker exec -i supabase-db psql -U postgres -d postgres -tAc "select api_key from ai_configs where account_id='$ACCOUNT'")"
${SIM_MODEL:+export SIM_MODEL=$SIM_MODEL}
export SIM_SITE=http://127.0.0.1:3001/api/bot/itinerary
export SIM_SECRET="\$(cat /var/www/travel-staging/.env /var/www/travel-staging/apps/web/.env 2>/dev/null | grep -m1 '^BOT_API_SECRET=' | cut -d= -f2- | tr -d '"')"
# The website's own tsx, pinned by its package-lock: nothing is downloaded here.
TSX=/var/www/travel-staging/apps/web/node_modules/tsx/dist/cli.mjs
cd \$D && node "\$TSX" bots/mytriplama/simulate-itinerary.ts "$FILTER" || true
RUN
bash "$ROOT/scripts/vps.sh" --put "$STAGE/." "$BOX/" >/dev/null
bash "$ROOT/scripts/vps.sh" --sudo "bash $BOX/run.sh"
