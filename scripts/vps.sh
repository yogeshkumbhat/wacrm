#!/usr/bin/env bash
# wacrm — open the VPS: port-knock, ssh, close the knock on the way out.
#
# 🔴 RUN IT WITH `bash`, never by sourcing it. The knock sequence is a bash ARRAY
# (`read -ra`); an interactive zsh errors on that syntax, and the failure looks
# exactly like the box being down: every port times out.
#
#   bash scripts/vps.sh                     # interactive shell
#   bash scripts/vps.sh 'uptime; free -m'   # one command, then exit
#   bash scripts/vps.sh --sudo 'pm2 list'   # same, as root
#   bash scripts/vps.sh --status            # supabase containers + pm2 + memory
#   bash scripts/vps.sh --put a.txt /tmp/   # copy a file up
#   bash scripts/vps.sh --logs              # pm2 logs for the app
#
# Connection details come from .vps.local.env at the repo root (gitignored).
# This repo carries its OWN copy; it never reads a sibling project's config.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENVFILE="${VPS_ENV_FILE:-$ROOT/.vps.local.env}"
[ -f "$ENVFILE" ] || { echo "missing $ENVFILE — see docs/deploy-vps.md" >&2; exit 1; }
set -a; . "$ENVFILE"; set +a
: "${VPS_PORT:=22}"

for bin in knock sshpass; do
  command -v "$bin" >/dev/null || { echo "need '$bin' (brew install $bin)" >&2; exit 1; }
done

knock_seq() { local -a p; IFS=',' read -ra p <<< "$1"; knock -d 500 "$VPS_HOST" "${p[@]}"; }
close() { knock_seq "$KNOCK_CLOSE" >/dev/null 2>&1 || true; }
trap close EXIT
knock_seq "$KNOCK_OPEN"; sleep 1

SSH=(sshpass -p "$VPS_PASSWORD" ssh -o StrictHostKeyChecking=no -p "$VPS_PORT" "$VPS_USER@$VPS_HOST")

# The ssh user is not root and is not in the docker group, so docker, pm2 and
# anything under /var/www needs `sudo -S` with the password piped in.
sudo_cmd() { printf "echo '%s' | sudo -S -p '' " "$VPS_PASSWORD"; }

case "${1:-}" in
  --sudo)
    [ $# -ge 2 ] || { echo "usage: --sudo '<command>'" >&2; exit 2; }
    "${SSH[@]}" "$(sudo_cmd) bash -c $(printf '%q' "$2")" ;;
  --status)
    "${SSH[@]}" "$(sudo_cmd) bash -c 'cd $SUPABASE_DIR && docker compose ps --format \"{{.Service}}\t{{.State}}\"';
      echo; $(sudo_cmd) pm2 list | sed -n '3,12p';
      echo; free -m | sed -n '1,3p'" ;;
  --put)
    [ $# -ge 3 ] || { echo "usage: --put <local> <remote>" >&2; exit 2; }
    sshpass -p "$VPS_PASSWORD" scp -o StrictHostKeyChecking=no -P "$VPS_PORT" -r "$2" "$VPS_USER@$VPS_HOST:$3" ;;
  --logs)
    "${SSH[@]}" "$(sudo_cmd) pm2 logs $APP_PM2 --lines ${2:-80} --nostream 2>&1 | tail -80" ;;
  --supabase-logs)
    "${SSH[@]}" "$(sudo_cmd) docker compose -f $SUPABASE_DIR/docker-compose.yml logs --tail ${2:-60}" ;;
  "") "${SSH[@]}" ;;
  *)  "${SSH[@]}" "$1" ;;
esac
