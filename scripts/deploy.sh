#!/usr/bin/env bash
# wacrm — ship this checkout to the VPS.
#
#   bash scripts/deploy.sh            # plan only, writes nothing
#   bash scripts/deploy.sh --yes      # actually deploy
#   bash scripts/deploy.sh --restart  # just restart pm2
#
# What it does, in order:
#   1. rsync the source (no node_modules, no .next, no .env) to /var/www/wacrm
#   2. npm ci && npm run build ON THE BOX  (arm64 Mac → x86 server, so the
#      native bits in a local build would be the wrong architecture)
#   3. assemble .next/standalone (static + public live outside it)
#   4. regenerate the pm2 ecosystem file from the server's .env
#   5. pm2 startOrReload, then curl the app to prove it answers
#
# 🔴 The server's /var/www/wacrm/.env is NEVER touched. It holds the
# Supabase service-role key, ENCRYPTION_KEY and the Meta app secret, and
# it is the file that decides what NEXT_PUBLIC_* gets baked into the
# build. Change it on the box, then redeploy.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENVFILE="${VPS_ENV_FILE:-$ROOT/.vps.local.env}"
[ -f "$ENVFILE" ] || { echo "missing $ENVFILE" >&2; exit 1; }
set -a; . "$ENVFILE"; set +a
: "${VPS_PORT:=22}"
: "${APP_DIR:=/var/www/wacrm}"
: "${APP_PM2:=wacrm-web}"
: "${APP_PORT:=3200}"

MODE=plan
case "${1:-}" in
  --yes) MODE=deploy ;;
  --restart) MODE=restart ;;
  "") MODE=plan ;;
  *) echo "unknown flag: $1" >&2; exit 2 ;;
esac

for bin in knock sshpass rsync; do
  command -v "$bin" >/dev/null || { echo "need '$bin' (brew install $bin)" >&2; exit 1; }
done

knock_seq() { local -a p; IFS=',' read -ra p <<< "$1"; knock -d 500 "$VPS_HOST" "${p[@]}"; }
close() { knock_seq "$KNOCK_CLOSE" >/dev/null 2>&1 || true; }
trap close EXIT
knock_seq "$KNOCK_OPEN"; sleep 1

SSH_OPTS=(-o StrictHostKeyChecking=no -p "$VPS_PORT")
ssh_do() { sshpass -p "$VPS_PASSWORD" ssh "${SSH_OPTS[@]}" "$VPS_USER@$VPS_HOST" "$@"; }
sudo_do() { ssh_do "echo '$VPS_PASSWORD' | sudo -S -p '' bash -c $(printf '%q' "$1")"; }

if [ "$MODE" = plan ]; then
  echo "PLAN — nothing will be written."
  echo "  source   $ROOT"
  echo "  target   $VPS_USER@$VPS_HOST:$APP_DIR"
  echo "  pm2      $APP_PM2 on :$APP_PORT"
  echo "  url      ${APP_URL:-http://$VPS_HOST:$APP_PORT}"
  echo
  sudo_do "ls -d $APP_DIR 2>/dev/null && echo 'target exists' || echo 'target will be created';
           pm2 describe $APP_PM2 >/dev/null 2>&1 && echo 'pm2 app exists' || echo 'pm2 app will be created';
           test -f $APP_DIR/.env && echo '.env present (kept)' || echo '🔴 .env MISSING — create it before deploying'"
  echo
  echo "Re-run with --yes to deploy."
  exit 0
fi

if [ "$MODE" = restart ]; then
  # 🔴 `pm2 restart <name> --update-env` does NOT re-read .env or the
  # ecosystem file — it reuses the environment pm2 already has for that
  # process. So changing a runtime secret and "restarting" silently
  # keeps the old value, and everything downstream fails in a way that
  # points anywhere but here. That cost an afternoon on 2026-08-27: a
  # corrected META_APP_SECRET sat in .env while the live process still
  # held the 28-character placeholder, and every inbound WhatsApp
  # webhook 401'd with a valid secret on disk.
  #
  # `startOrReload <ecosystem>` re-reads the file, which re-reads .env.
  # Then we PROVE it landed by comparing the running process's own
  # environment against the file, rather than trusting the exit code.
  sudo_do "cd $APP_DIR && pm2 startOrReload ecosystem.config.js --update-env >/dev/null && sleep 3
    pid=\$(pm2 jlist | python3 -c \"import sys,json;[print(p['pid']) for p in json.load(sys.stdin) if p['name']=='$APP_PM2']\")
    drift=0
    while IFS='=' read -r k v; do
      case \"\$k\" in ''|\#*) continue ;; esac
      pv=\$(tr '\\0' '\\n' < /proc/\$pid/environ | grep \"^\$k=\" | cut -d= -f2-)
      if [ \"\$pv\" != \"\$v\" ]; then echo \"🔴 \$k did not reach the process\"; drift=1; fi
    done < <(grep -E '^[A-Z0-9_]+=' .env)
    [ \$drift -eq 0 ] && echo 'env verified: the running process matches .env'
    pm2 describe $APP_PM2 | sed -n '4,9p'"
  exit 0
fi

echo "→ 1/5 upload source"
sudo_do "mkdir -p $APP_DIR && chown -R $VPS_USER $APP_DIR"
rsync -az --delete \
  --exclude '.git' --exclude 'node_modules' --exclude '.next' \
  --exclude '.env' --exclude '.env.*' --exclude 'supabase/.branches' \
  --exclude 'supabase/.temp' --exclude '.vps.local.env' \
  -e "sshpass -p $VPS_PASSWORD ssh ${SSH_OPTS[*]}" \
  "$ROOT/" "$VPS_USER@$VPS_HOST:$APP_DIR/"

echo "→ 2/5 install + build (this is the slow part)"
sudo_do "cd $APP_DIR && test -f .env || { echo '🔴 $APP_DIR/.env missing'; exit 1; }
  export NODE_OPTIONS=--max-old-space-size=1536
  npm ci --no-audit --no-fund
  # Clean build. A retained .next let an incremental build reuse a
  # standalone bundle that was missing a traced module, which is how a
  # green build shipped a crash-looping server on 2026-08-27. The extra
  # minute is worth never debugging that again.
  rm -rf .next
  npm run build"

echo "→ 3/5 assemble standalone"
sudo_do "cd $APP_DIR && cp -r public .next/standalone/ && cp -r .next/static .next/standalone/.next/ && cp .env .next/standalone/.env"

echo "→ 4/5 pm2"
sudo_do "cd $APP_DIR && cat > ecosystem.config.js <<'EOF'
// Generated by scripts/deploy.sh — edit .env, not this file.
const fs = require('fs')
const env = { NODE_ENV: 'production', PORT: '$APP_PORT', HOSTNAME: '127.0.0.1' }
for (const line of fs.readFileSync(__dirname + '/.env', 'utf8').split('\n')) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*\$/)
  if (m) env[m[1]] = m[2].replace(/^['\"]|['\"]\$/g, '')
}
module.exports = {
  apps: [{
    name: '$APP_PM2',
    script: '.next/standalone/server.js',
    cwd: '$APP_DIR',
    instances: 1,
    exec_mode: 'fork',
    max_memory_restart: '512M',
    env,
  }],
}
EOF
  pm2 startOrReload ecosystem.config.js --update-env && pm2 save >/dev/null"

echo "→ 5/5 verify"
# 🔴 A deploy that leaves the app crash-looping must FAIL, loudly.
# On 2026-08-27 a build succeeded, pm2 reported "online", and the
# process was restarting 19 times a minute on MODULE_NOT_FOUND — the
# old one-shot curl printed "→ 000" and the script moved on. pm2's
# "online" means "I started it", not "it works".
sudo_do "for i in \$(seq 1 12); do
    code=\$(curl -s -o /dev/null -m 5 -w '%{http_code}' http://127.0.0.1:$APP_PORT/login)
    if [ \"\$code\" = '200' ]; then echo \"local :$APP_PORT → 200\"; exit 0; fi
    sleep 3
  done
  echo \"🔴 local :$APP_PORT never answered 200 (last: \$code) — the app is not serving\"
  pm2 describe $APP_PM2 | grep -E 'status|restarts' | head -2
  pm2 logs $APP_PM2 --lines 15 --nostream 2>&1 | tail -8
  exit 1"

[ -n "${APP_URL:-}" ] && curl -s -o /dev/null -w "public $APP_URL → %{http_code}\n" "$APP_URL/login" || true
echo "done"
