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
# The knowledge base lives in the private website repository.
KB="${SIM_KB:-$ROOT/../mytriplama/data/knowledge/sri-lanka.md}"
[ -f "$KB" ] && cp "$KB" "$STAGE/kb.md" || echo "no knowledge base at $KB: planned trips will fail" >&2
# Our cost rates, private too.
RATES="${SIM_RATES:-$ROOT/../mytriplama/data/rates/sri-lanka-costs.json}"
[ -f "$RATES" ] && cp "$RATES" "$STAGE/rates.json" || echo "no cost rates at $RATES: no estimates" >&2
# SIM_SCRIPT=chat-server.ts starts the live chat for testers instead (see that file).
SCRIPT="${SIM_SCRIPT:-simulate-itinerary.ts}"
[[ "$SCRIPT" =~ ^[a-z-]+\.ts$ ]] || { echo "bad SIM_SCRIPT" >&2; exit 2; }
if [ "$SCRIPT" = chat-server.ts ]; then
  # Known to this user and to the private folder on the server only.
  TOKEN_FILE="${TMPDIR:-/tmp}/wsim-token"
  rm -f "$TOKEN_FILE"
  (umask 077; openssl rand -hex 32 > "$TOKEN_FILE")
  cp -p "$TOKEN_FILE" "$STAGE/token"
fi
cat > "$STAGE/run.sh" <<RUN
set -e
trap 'rm -rf $BOX' EXIT
D=$BOX/run; mkdir \$D; tar -C \$D -xf $BOX/src.tar 2>/dev/null
ln -s /var/www/wacrm-fotolama/node_modules \$D/node_modules
export ENCRYPTION_KEY="\$(grep '^ENCRYPTION_KEY=' /var/www/wacrm-fotolama/.env | cut -d= -f2- | tr -d '"')"
export SIM_ENCRYPTED_KEY="\$(docker exec -i supabase-db psql -U postgres -d postgres -tAc "select api_key from ai_configs where account_id='$ACCOUNT'")"
${SIM_MODEL:+export SIM_MODEL=$SIM_MODEL}
export SIM_KB=$BOX/kb.md
export ITINERARY_COST_RATES="\$(cat $BOX/rates.json 2>/dev/null)"
export SIM_TOKEN_FILE=$BOX/token
export SIM_SITE=http://127.0.0.1:3001/api/bot/itinerary
export SIM_SECRET="\$(cat /var/www/travel-staging/.env /var/www/travel-staging/apps/web/.env 2>/dev/null | grep -m1 '^BOT_API_SECRET=' | cut -d= -f2- | tr -d '"')"
# The website's own tsx, pinned by its package-lock: nothing is downloaded here.
TSX=/var/www/travel-staging/apps/web/node_modules/tsx/dist/cli.mjs
cd \$D && node "\$TSX" bots/mytriplama/$SCRIPT "$FILTER" || true
RUN
bash "$ROOT/scripts/vps.sh" --put "$STAGE/." "$BOX/" >/dev/null
if [ "$SCRIPT" = chat-server.ts ]; then
  # On its own on the server; this machine only keeps a connection to it, http://127.0.0.1:4455,
  # and opens it again whenever it drops. Ctrl-C ends the connection, /stop ends the chat.
  bash "$ROOT/scripts/vps.sh" --sudo "nohup setsid bash $BOX/run.sh > $BOX/chat.log 2>&1 < /dev/null & sleep 1"
  set -a; . "${VPS_ENV_FILE:-$ROOT/.vps.local.env}"; set +a
  IFS=, read -ra OPEN <<< "$KNOCK_OPEN"
  for _ in $(seq 200); do
    knock -d 500 "$VPS_HOST" "${OPEN[@]}" || true; sleep 1
    sshpass -p "$VPS_PASSWORD" ssh -N -o StrictHostKeyChecking=no -o ExitOnForwardFailure=yes -o ConnectTimeout=10 -o ServerAliveInterval=10 -o ServerAliveCountMax=2 \
      -p "${VPS_PORT:-22}" -L 4455:127.0.0.1:4455 "$VPS_USER@$VPS_HOST" || true
    sleep 3
  done
else
  bash "$ROOT/scripts/vps.sh" --sudo "bash $BOX/run.sh"
fi
