# ADR-003: Dev login, one click into an account on a local server

**Date:** 2026-12-01

## Context

Trying a change in the PWA meant creating an account with the admin CLI and typing its password,
and the agents that show changes in Flow's preview pane each seeded their own. humane.tools' other
apps (Todos, Mail, Links) have had a dev login since ht's ADR-009: one click signs in the fixed
account dev@humane.test at the accounts provider, and every app follows through its own "Sign in
with humane tools". Notable signs in through the same provider (`notable` client), but nothing
ran that pipeline locally.

## Decision

- **`NOTABLE_DEV_LOGIN=1`** turns it on (`web/server/src/devLogin.ts`). The server refuses to
  start with it unless every URL it is configured with (`NOTABLE_PUBLIC_ORIGIN`,
  `NOTABLE_ACCOUNTS_URL`, `NOTABLE_HT_URL`) is plain http on localhost, 127.0.0.1 or
  `*.localhost`. A deployed server can't run it, whatever its environment says.
- **The account is `dev`**, made on first start with a password nobody knows, and linked to the
  provider's dev@humane.test beside `NOTABLE_HT_LINKS`.
- **Through the provider when there is one.** `GET /api/login-methods` answers `devLogin`
  (`through: "accounts"` or `"notable"`), which makes the login page show the button. With
  `NOTABLE_ACCOUNTS_URL`, the button goes to `GET /api/dev-login`, which leads to the provider's
  `dev-login?then=<origin>/api/oidc/start`: the browser is signed in at humane.tools as
  dev@humane.test and comes back through the ordinary sign-in, as in Todos, Mail and Links.
  Without the provider (and from scripts: seeds, agents) `POST /api/dev-login` signs `dev` in at
  once and answers like `POST /api/login`.
- **`web/dev.sh`** runs the whole pipeline: ht's Todos backend from a checkout beside this one
  (`$HT_DIR`) in accounts mode with `DEV_LOGIN=1` and Notable as its `notable` client (fixed
  dev-only secret), Notable's server, and the PWA on http://localhost:5173. Without an ht
  checkout it runs without the provider.

## Consequences

One click gives a signed-in account with a library in a local checkout, and with `web/dev.sh` the
same humane.tools account as in a local Todos, Mail or Links. Flow's preview pane can't reach a
provider on the machine it runs on, so there the button signs in at Notable directly.

The Android app has no dev login yet.
