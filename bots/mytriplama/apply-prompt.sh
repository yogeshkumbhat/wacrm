#!/usr/bin/env bash
# Push bots/mytriplama/system-prompt.txt to the live Mytriplama account
# (ai_configs.system_prompt). Changes only the prompt: the Gemini key,
# switches and tags stay as they are. Takes effect on the next message,
# no deploy or restart needed.
#
#   bash bots/mytriplama/apply-prompt.sh          # show what would change
#   bash bots/mytriplama/apply-prompt.sh --yes    # write it
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PROMPT="$ROOT/bots/mytriplama/system-prompt.txt"
ACCOUNT=cf50fac1-32b4-4e81-803a-e722328a12ce
grep -q '\$P\$' "$PROMPT" && { echo "prompt may not contain \$P\$" >&2; exit 1; }
SQL="update ai_configs set system_prompt = \$P\$$(cat "$PROMPT")\$P\$ where account_id = '$ACCOUNT' returning length(system_prompt), updated_at;"
if [ "${1:-}" != "--yes" ]; then
  echo "Would set the Mytriplama prompt to $(wc -c < "$PROMPT") bytes from $PROMPT. Re-run with --yes."
  exit 0
fi
TMP="$(mktemp)"; trap 'rm -f "$TMP"' EXIT; printf '%s\n' "$SQL" > "$TMP"
bash "$ROOT/scripts/vps.sh" --put "$TMP" /tmp/mtl-prompt.sql
bash "$ROOT/scripts/vps.sh" --sudo "docker exec -i supabase-db psql -U postgres -d postgres -v ON_ERROR_STOP=1 < /tmp/mtl-prompt.sql; rm -f /tmp/mtl-prompt.sql"
