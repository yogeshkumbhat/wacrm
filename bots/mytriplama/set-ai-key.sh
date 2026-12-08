#!/usr/bin/env bash
# Point the live Mytriplama bot at a provider + key (ai_configs row).
# The key is encrypted ON THE SERVER with the wacrm-fotolama ENCRYPTION_KEY
# (the app that receives the webhooks; see README "Which app runs the bot").
# The previous provider/model/key are copied to backup_ai_configs_mytriplama first.
#
#   AI_KEY=... bash bots/mytriplama/set-ai-key.sh anthropic claude-sonnet-5-5 [--yes]
#   roll back:  bash bots/mytriplama/set-ai-key.sh --restore [--yes]
#               (restores the latest backup on a different provider than the live one)
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ACCOUNT=cf50fac1-32b4-4e81-803a-e722328a12ce
PSQL='docker exec -i supabase-db psql -U postgres -d postgres -v ON_ERROR_STOP=1'
if [ "${1:-}" = "--restore" ]; then
  [ "${2:-}" = "--yes" ] || { echo "Would restore the last backup row. Re-run with --yes."; exit 0; }
  bash "$ROOT/scripts/vps.sh" --sudo "$PSQL -c \"update ai_configs a set provider=b.provider, model=b.model, api_key=b.api_key, updated_at=now() from (select k.* from backup_ai_configs_mytriplama k where k.provider <> (select provider from ai_configs where account_id='$ACCOUNT') order by k.saved_at desc limit 1) b where a.account_id='$ACCOUNT' returning a.provider, a.model\""
  exit 0
fi
PROVIDER="${1:?provider: anthropic|gemini|openai}"; MODEL="${2:?model}"
[[ "$PROVIDER" =~ ^(anthropic|gemini|openai)$ ]] || { echo "bad provider" >&2; exit 2; }
[[ "$MODEL" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "bad model" >&2; exit 2; }
: "${AI_KEY:?set AI_KEY}"
[ "${3:-}" = "--yes" ] || { echo "Would set Mytriplama to $PROVIDER / $MODEL with a new key. Re-run with --yes."; exit 0; }
umask 077
# Random name, private mode (scp keeps 0700/0600), in the ssh user's home, not a fixed /tmp path.
R="aikey-$(openssl rand -hex 8)"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT; mkdir "$TMP/$R"
printf '%s' "$AI_KEY" > "$TMP/$R/key"
cat > "$TMP/$R/run.sh" <<RUN
set -e
K="\$(getent passwd \$SUDO_USER | cut -d: -f6)/$R"
cd /var/www/wacrm-fotolama
export ENCRYPTION_KEY="\$(grep '^ENCRYPTION_KEY=' .env | cut -d= -f2- | tr -d '"')"
ENC="\$(K=\$K node -e '
const c=require("crypto"),k=Buffer.from(process.env.ENCRYPTION_KEY,"hex"),iv=c.randomBytes(12);
const t=require("fs").readFileSync(process.env.K+"/key","utf8").trim();
const x=c.createCipheriv("aes-256-gcm",k,iv);let e=x.update(t,"utf8","hex")+x.final("hex");
process.stdout.write(iv.toString("hex")+":"+e+":"+x.getAuthTag().toString("hex"))')"
rm -f \$K/key
$PSQL <<SQL
create table if not exists backup_ai_configs_mytriplama (saved_at timestamptz default now(), provider text, model text, api_key text);
insert into backup_ai_configs_mytriplama (provider, model, api_key) select provider, model, api_key from ai_configs where account_id='$ACCOUNT';
update ai_configs set provider='$PROVIDER', model='$MODEL', api_key='\$ENC', updated_at=now() where account_id='$ACCOUNT' returning provider, model, is_active, auto_reply_enabled;
SQL
rm -rf \$K
RUN
bash "$ROOT/scripts/vps.sh" --put "$TMP/$R" "$R" >/dev/null
bash "$ROOT/scripts/vps.sh" --sudo "bash \$(getent passwd \$SUDO_USER | cut -d: -f6)/$R/run.sh"
