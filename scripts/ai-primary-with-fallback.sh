#!/usr/bin/env bash
# Point an account's bot at a NEW primary AI provider and keep the CURRENT
# provider as its fallback (migration 043). Run it against the instance
# that receives the webhooks: VPS_ENV_FILE must point at that instance's
# env (crm.fotolama.com = wacrm-fotolama), because the key is encrypted
# ON THE SERVER with that app's ENCRYPTION_KEY.
#
#   AI_KEY=... VPS_ENV_FILE=<env> bash scripts/ai-primary-with-fallback.sh <account-name> anthropic claude-sonnet-5-5 [--yes]
#   roll back:  VPS_ENV_FILE=<env> bash scripts/ai-primary-with-fallback.sh <account-name> --restore [--yes]
#
# The current row is copied to backup_ai_configs first, so --restore
# puts provider/model/key/fallback back exactly as they were.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NAME="${1:?account name, e.g. FotoLama}"
NAME_RE='^[A-Za-z0-9 ._-]+$'
[[ "$NAME" =~ $NAME_RE ]] || { echo "bad account name" >&2; exit 2; }
: "${VPS_ENV_FILE:?set VPS_ENV_FILE to the env of the instance that receives webhooks}"
APP_DIR="$(grep '^APP_DIR=' "$VPS_ENV_FILE" | cut -d= -f2- | tr -d '"')"
PSQL='docker exec -i supabase-db psql -U postgres -d postgres -v ON_ERROR_STOP=1'
ACC="(select id from accounts where name='$NAME')"

if [ "${2:-}" = "--restore" ]; then
  [ "${3:-}" = "--yes" ] || { echo "Would restore $NAME's last backup. Re-run with --yes."; exit 0; }
  bash "$ROOT/scripts/vps.sh" --sudo "$PSQL -c \"update ai_configs a set provider=b.provider, model=b.model, api_key=b.api_key, fallback_provider=b.fallback_provider, fallback_model=b.fallback_model, fallback_api_key=b.fallback_api_key, updated_at=now() from (select * from backup_ai_configs where account_id=$ACC order by saved_at desc limit 1) b where a.account_id=$ACC returning a.provider, a.model, a.fallback_provider, a.fallback_model\""
  exit 0
fi
PROVIDER="${2:?provider: anthropic|gemini|openai}"; MODEL="${3:?model}"
[[ "$PROVIDER" =~ ^(anthropic|gemini|openai)$ ]] || { echo "bad provider" >&2; exit 2; }
[[ "$MODEL" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "bad model" >&2; exit 2; }
: "${AI_KEY:?set AI_KEY}"
[ "${4:-}" = "--yes" ] || { echo "Would set $NAME to $PROVIDER / $MODEL and keep its current provider as the fallback. Re-run with --yes."; exit 0; }

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT; mkdir "$TMP/aiprim"
printf '%s' "$AI_KEY" > "$TMP/aiprim/key"
cat > "$TMP/aiprim/run.sh" <<RUN
set -e
cd $APP_DIR
export ENCRYPTION_KEY="\$(grep '^ENCRYPTION_KEY=' .env | cut -d= -f2- | tr -d '"')"
ENC="\$(node -e '
const c=require("crypto"),k=Buffer.from(process.env.ENCRYPTION_KEY,"hex"),iv=c.randomBytes(12);
const t=require("fs").readFileSync("/tmp/aiprim/key","utf8").trim();
const x=c.createCipheriv("aes-256-gcm",k,iv);let e=x.update(t,"utf8","hex")+x.final("hex");
process.stdout.write(iv.toString("hex")+":"+e+":"+x.getAuthTag().toString("hex"))')"
rm -f /tmp/aiprim/key
$PSQL <<SQL
create table if not exists backup_ai_configs (saved_at timestamptz default now(), account_id uuid, provider text, model text, api_key text, fallback_provider text, fallback_model text, fallback_api_key text);
insert into backup_ai_configs (account_id, provider, model, api_key, fallback_provider, fallback_model, fallback_api_key)
  select account_id, provider, model, api_key, fallback_provider, fallback_model, fallback_api_key from ai_configs where account_id=$ACC;
-- the current primary becomes the fallback, unless it is already this provider
update ai_configs set
  fallback_provider = case when provider <> '$PROVIDER' then provider else fallback_provider end,
  fallback_model    = case when provider <> '$PROVIDER' then model    else fallback_model end,
  fallback_api_key  = case when provider <> '$PROVIDER' then api_key  else fallback_api_key end,
  provider='$PROVIDER', model='$MODEL', api_key='\$ENC', updated_at=now()
where account_id=$ACC
returning provider, model, fallback_provider, fallback_model, is_active, auto_reply_enabled;
SQL
rm -rf /tmp/aiprim
RUN
bash "$ROOT/scripts/vps.sh" --put "$TMP/aiprim" /tmp/ >/dev/null
bash "$ROOT/scripts/vps.sh" --sudo "chmod 700 /tmp/aiprim; bash /tmp/aiprim/run.sh"
