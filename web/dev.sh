#!/usr/bin/env bash
# Notable for development: its server, the PWA (Vite) and humane.tools' accounts provider, with
# dev login on (server/src/devLogin.ts). Open http://localhost:5173 and click "Dev login": the
# provider signs the browser in as its dev account dev@humane.test (ht's ADR-009), and
# "Sign in with humane tools" brings it back as Notable's account `dev`, as in Todos, Mail and
# Links. Ctrl-C stops everything.
#
# The provider is the real one: ht's Todos backend in accounts mode with Notable as its `notable`
# client, from an ht checkout ($HT_DIR, default ../ht beside this repository, with apps/todos'
# dependencies installed). Without one, dev login signs in here, without the provider.
# State lives in .dev/ (delete it to start over). Ports: NOTABLE_DEV_PORT (the PWA, 5173),
# NOTABLE_DEV_API_PORT (the server, 3030), NOTABLE_DEV_ACCOUNTS_PORT (the provider, 3036, and the
# one after it for its sync server).
set -euo pipefail
cd "$(dirname "$0")"
ROOT=$(git rev-parse --show-toplevel)
HT_DIR="${HT_DIR:-$ROOT/../ht}"
APP_PORT="${NOTABLE_DEV_PORT:-5173}"
API_PORT="${NOTABLE_DEV_API_PORT:-3030}"
ACCOUNTS_PORT="${NOTABLE_DEV_ACCOUNTS_PORT:-3036}"
APP_URL="http://localhost:$APP_PORT"
ACCOUNTS_URL="http://localhost:$ACCOUNTS_PORT"
# Fixed: it only ever reaches this machine's provider.
CLIENT_SECRET="dev-only-notable-oidc-client-secret-0123456789"
STATE="$PWD/.dev"

note() { printf '\033[1m[dev]\033[0m %s\n' "$*"; }
wait_for() { # wait_for <name> <url>
  for _ in $(seq 60); do
    if curl -sf -o /dev/null -m 2 "$2"; then return 0; fi
    sleep 1
  done
  echo "[dev] $1 did not come up at $2" >&2
  return 1
}

[ -d node_modules ] || npm ci --no-audit --no-fund
mkdir -p "$STATE/notable" "$STATE/accounts"
trap 'kill $(jobs -p) 2>/dev/null' EXIT

if [ -f "$HT_DIR/apps/todos/backend/backend.ts" ] && [ -d "$HT_DIR/apps/todos/node_modules" ]; then
  note "accounts provider $ACCOUNTS_URL (ht at $HT_DIR), log in .dev/accounts.log"
  (cd "$HT_DIR/apps/todos" &&
    AUTH_PORT="$ACCOUNTS_PORT" SYNC_PORT="$((ACCOUNTS_PORT + 1))" \
    DATA_DIR="$STATE/accounts" AUTH_DB_PATH="$STATE/accounts/auth.sqlite" \
    BETTER_AUTH_URL="http://127.0.0.1:$ACCOUNTS_PORT" \
    BETTER_AUTH_SECRET="dev-only-accounts-better-auth-secret-0123456789" \
    ACCOUNTS_URL="$ACCOUNTS_URL" \
    OIDC_NOTABLE_CLIENT_SECRET="$CLIENT_SECRET" \
    OIDC_NOTABLE_REDIRECT_URLS="$APP_URL/api/oidc/callback" \
    DISABLE_EMAIL_VERIFICATION=true RESEND_API_KEY=dev SHARE_TOKEN_KEY=dev \
    DEV_LOGIN=1 \
    exec bun backend/backend.ts >"$STATE/accounts.log" 2>&1) &
  wait_for accounts "$ACCOUNTS_URL/api/auth/.well-known/openid-configuration"
  export NOTABLE_ACCOUNTS_URL="$ACCOUNTS_URL" NOTABLE_OIDC_CLIENT_SECRET="$CLIENT_SECRET"
else
  note "no ht checkout at $HT_DIR (set HT_DIR; needs apps/todos/node_modules): dev login without the provider"
fi

NOTABLE_STATE_DIR="$STATE/notable" NOTABLE_LISTEN="127.0.0.1:$API_PORT" \
  NOTABLE_PUBLIC_ORIGIN="$APP_URL" NOTABLE_DEV_LOGIN=1 \
  node server/src/main.ts &
wait_for notable "http://127.0.0.1:$API_PORT/api/health"
note "Notable $APP_URL"
cd app
NOTABLE_DEV_API="http://127.0.0.1:$API_PORT" node ../node_modules/vite/bin/vite.js --port "$APP_PORT" --strictPort --host localhost
