#!/usr/bin/env bash
# Local only: Notable, its server and the PWA, in Flow's preview pane (a dev server whose dir is
# this directory), to try Readings against a local Links. $PORT and $BASE come from the pane.
#
# The server listens on 127.0.0.1:$NOTABLE_PREVIEW_API_PORT (3041), which is the NOTABLE_URL a
# local Links worker calls; its state is in .preview/state (delete .preview/ to start over).
# The bridge secret is .preview/bridge-secret, made on the first run: a local Links worker takes
# it as NOTABLE_BRIDGE_SECRET. .preview/local.env, sourced if it exists, may set
#   NOTABLE_PREVIEW_API_PORT  the server's port (3041)
#   NOTABLE_PREVIEW_HT_SUB    the humane.tools sub the seeded account is linked to (what Links sends
#                             as x-account-sub for its signed-in user)
#   NOTABLE_LINKS_WORKER_URL  the local Links worker, for pushing ratings to it (unset: no push)
# The seeded account (preview/seed.ts): beat / notable-preview. Dev login is on (the account `dev`,
# server/src/devLogin.ts), signing in here: the pane can't reach a provider on this machine.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p .preview/state
if [ -f .preview/local.env ]; then . .preview/local.env; fi
api_port=${NOTABLE_PREVIEW_API_PORT:-3041}
[ -d node_modules ] || npm ci --no-audit --no-fund
if [ ! -s .preview/bridge-secret ]; then
  (umask 077; node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))' > .preview/bridge-secret)
fi

export NOTABLE_STATE_DIR="$PWD/.preview/state"
export NOTABLE_LISTEN="127.0.0.1:$api_port"
export NOTABLE_DEV_LOGIN=1
export NOTABLE_LINKS_BRIDGE_SECRET="$(cat .preview/bridge-secret)"
export NOTABLE_LINKS_WORKER_URL="${NOTABLE_LINKS_WORKER_URL:-}"
# Pages on this machine may be sent too (a local test page); never in production.
export NOTABLE_LINKS_FETCH_PRIVATE=1
export NOTABLE_PREVIEW_HT_SUB="${NOTABLE_PREVIEW_HT_SUB:-preview-sub}"
node preview/seed.ts

node server/src/main.ts &
trap 'kill $(jobs -p) 2>/dev/null' EXIT
cd app
NOTABLE_PREVIEW_API="http://127.0.0.1:$api_port" \
  node ../node_modules/vite/bin/vite.js --config ../preview/vite.config.ts --port "$PORT" --strictPort --base "$BASE" --host 127.0.0.1
