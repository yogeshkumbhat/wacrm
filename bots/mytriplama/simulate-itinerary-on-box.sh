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
TMP="$(mktemp -d)"; STAGE="$TMP/wsimit"; mkdir -p "$STAGE"
trap 'rm -rf "$TMP"' EXIT
COPYFILE_DISABLE=1 tar -C "$ROOT" -cf "$STAGE/src.tar" src bots/mytriplama tsconfig.json package.json
cat > "$STAGE/run.sh" <<RUN
set -e
D=/tmp/wsimit-run; rm -rf \$D; mkdir -p \$D; tar -C \$D -xf /tmp/wsimit/src.tar 2>/dev/null
ln -s /var/www/wacrm-fotolama/node_modules \$D/node_modules
export ENCRYPTION_KEY="\$(grep '^ENCRYPTION_KEY=' /var/www/wacrm-fotolama/.env | cut -d= -f2- | tr -d '"')"
export SIM_ENCRYPTED_KEY="\$(docker exec -i supabase-db psql -U postgres -d postgres -tAc "select api_key from ai_configs where account_id='$ACCOUNT'")"
${SIM_MODEL:+export SIM_MODEL=$SIM_MODEL}
export SIM_SITE=http://127.0.0.1:3001/api/bot/itinerary
export SIM_SECRET="\$(cat /var/www/travel-staging/.env /var/www/travel-staging/apps/web/.env 2>/dev/null | grep -m1 '^BOT_API_SECRET=' | cut -d= -f2- | tr -d '"')"
cd \$D && npx -y tsx bots/mytriplama/simulate-itinerary.ts "$FILTER" || true
rm -rf \$D /tmp/wsimit
RUN
bash "$ROOT/scripts/vps.sh" --put "$STAGE" /tmp/ >/dev/null
bash "$ROOT/scripts/vps.sh" --sudo "bash /tmp/wsimit/run.sh"
