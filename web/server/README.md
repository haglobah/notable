# notable-server

The always-on peer for Notable sync. It does three things:
- relays and stores Automerge documents for each account,
- stores uploaded files (PDF, EPUB, images) by SHA-256,
- holds the accounts.

It never renders anything for clients; they generate PDFs themselves (ADR-001). The one
exception is the Links bridge (below), which turns a web page sent from Links into an EPUB.

Runtime: Node 24. The `.ts` files run directly, with no build step. Passwords use the built-in
`crypto.argon2`, and the database is the built-in `node:sqlite`.

## Run

```sh
npm install                      # in web/
NOTABLE_STATE_DIR=/var/lib/notable node src/main.ts
printf 'a password\n' | NOTABLE_STATE_DIR=/var/lib/notable node src/cli.ts user add alice
```

| Variable | Default | Meaning |
|---|---|---|
| `NOTABLE_STATE_DIR` | required | Database, docs, files |
| `NOTABLE_LISTEN` | `127.0.0.1:3030` | `host:port` |
| `NOTABLE_PUBLIC_ORIGIN` | unset | e.g. `https://notable.example.org`. Cookie-authenticated requests must come from this origin, and cookies get `Secure` when it is https. When unset, the `Origin` header must match the `Host` header (development only). |
| `NOTABLE_TRUST_PROXY` | `0` | `1`: take the client IP from the last `X-Forwarded-For` entry. Needed behind a reverse proxy, or every login shares the proxy's IP for rate limiting. |
| `NOTABLE_OPEN_SIGNUP` | `0` | `1`: allow `POST /api/signup` |
| `NOTABLE_MAX_BLOB_MIB` | `512` | Largest file upload |
| `NOTABLE_STATIC_DIR` | unset | The built PWA (`web/app/dist`). Served from the same origin, so the session cookie reaches `/api` and `/sync`. Unset serves only the API. The NixOS module sets it to the packaged app. |
| `NOTABLE_HT_URL` | unset | humane tools' auth server, e.g. `https://todos.humane.tools`. See [humane tools sign-in](#humane-tools-sign-in). |
| `NOTABLE_HT_LINKS` | unset | `name=email,…`: which humane tools account may sign in as which account |
| `NOTABLE_ACCOUNTS_URL`, `NOTABLE_OIDC_CLIENT_SECRET` | unset | The humane.tools accounts provider (OIDC) and this server's secret as its `notable` client: "Sign in with humane tools". Both or neither; needs `NOTABLE_PUBLIC_ORIGIN`. See [humane tools sign-in](#humane-tools-sign-in). |
| `NOTABLE_CONNECT_CLIENTS` | unset | `name=url,…`: apps that may connect to an account through the provider (`GET /api/connect`), with the exact redirect URLs each may get a code at. Needs `NOTABLE_ACCOUNTS_URL`. |
| `NOTABLE_LINKS_BRIDGE_SECRET` | unset | The secret shared with the Links worker (32+ characters); turns on the [Links bridge](#links-bridge-readings). Unset: off. |
| `NOTABLE_LINKS_WORKER_URL` | unset | The Links worker, e.g. `https://worker.links.humane.tools`: where rating and finished changes of entries sent from Links go. Needs the secret. |
| `NOTABLE_LINKS_FETCH_MAX_MIB` | `64` | Largest page or file the bridge fetches (and never more than `NOTABLE_MAX_BLOB_MIB`) |
| `NOTABLE_LINKS_FETCH_PRIVATE` | `0` | `1`: the bridge may fetch from private and loopback addresses and any port. Local previews and tests only. |
| `NOTABLE_DEV_LOGIN` | `0` | `1`: one-click sign-in as the account `dev`, local development only (refused unless every URL above is http on this machine). See [Dev login](#dev-login). |
| `NOTABLE_SESSION_IDLE_DAYS` | `180` | A session unused this long expires |
| `NOTABLE_DOC_IDLE_MINUTES` | `10` | A doc no device has synced this long leaves memory (see [Memory](#memory)) |
| `NOTABLE_METRICS_PORT` | unset | Prometheus metrics on `127.0.0.1:<port>/metrics`; unset: none (see [Memory](#memory)) |
| `NOTABLE_ARGON2_MEMORY_KIB`, `NOTABLE_ARGON2_PASSES` | `19456`, `2` | argon2id cost (OWASP baseline). Existing hashes keep their own parameters. |

State layout:
- `notable.db`: SQLite in WAL mode.
- `docs/`: automerge-repo NodeFS storage.
- `blobs/ab/<sha256>`: uploaded files.
- `tmp/`: in-flight uploads, emptied on start.

Back up the whole directory.

## Memory

A loaded Automerge doc costs about 50 times its size on disk: Automerge keeps a JS object for
every map and list, and a PDF notebook has a page map per page of its PDF (a 2,466-page book: 121
kB on disk, 11 MB loaded). automerge-repo keeps every doc a device has synced loaded until the
process ends, and the tablet syncs every notebook, so the whole library lived in memory: 368
notebooks, 13 MB on disk, 800 MB of RSS (2026-12-02).

So `src/idleDocs.ts` unloads a doc once no message for it has gone either way for
`NOTABLE_DOC_IDLE_MINUTES`, checked every minute. The next message loads it from disk again, as
after a restart. Libraries the Links bridge watches stay loaded. A sweep that unloaded something
ends with a full GC that returns the freed memory to the system (50 to 200 ms); after an ordinary
one V8 kept the pages, and RSS stayed at 700 MB with 21 MB of heap in use. Measured on that
library: 710 MB of RSS while the tablet syncs everything, 240 MB once it is idle (134 MB at boot). Unloading relies on two fixes to
automerge-repo 2.5.6 that `web/scripts/patch-deps.mjs` applies after every install (postinstall,
and in `nix/package.nix`): without them an unloaded doc stays reachable for good, and unloading
writes an empty doc over the stored one. A third fix there keeps a device that drops off while
sending a new doc from ending the process when the next device asks for that doc. The script refuses another automerge-repo version, so an
upgrade means checking whether the fixes are still needed.

`NOTABLE_METRICS_PORT` serves, on 127.0.0.1 only:

| Series | Meaning |
|---|---|
| `process_resident_memory_bytes`, `process_start_time_seconds` | RSS; start time (restarts) |
| `nodejs_heap_size_used_bytes`, `nodejs_heap_size_total_bytes`, `nodejs_external_memory_bytes` | V8 heap; memory outside it (Automerge's and MuPDF's WASM) |
| `notable_docs_loaded` | Docs in memory |
| `notable_docs_unloaded_total` | Docs unloaded after sitting idle |
| `notable_sync_sockets` | Open sync WebSockets |

## HTTP API

Authentication works one of two ways:
- **Bearer:** `Authorization: Bearer <token>`, for Android and scripts.
- **Cookie:** the `notable_session` cookie (`HttpOnly`, `SameSite=Strict`, `Path=/`), for the PWA.

A cookie-authenticated request that changes state, including the sync WebSocket upgrade, must
carry an allowed `Origin`.

| Request | Result |
|---|---|
| `GET /api/health` | `{ok: true}`, no auth |
| `POST /api/login {username, password}` | `200 {token, username}` and sets the cookie. With `NOTABLE_HT_URL`, an email as `username` signs in with humane tools instead; `username` in the answer is still the Notable account's. `403` for an HT account that isn't linked or whose email is unverified, `503` when HT can't be reached. Returns `401` for a wrong password or an unknown user (same body, same argon2 cost). Returns `429` with `Retry-After` after 5 failures per username or 30 per IP in 15 minutes. |
| `POST /api/signup {username, password}` | `201` like login. `404` unless open signup is enabled; `409` if the name is taken; `400` for a bad name or a password under 10 characters. |
| `POST /api/logout` | `204`. Revokes this session and closes its sync sockets. |
| `GET /api/login-methods` | `{password: true, humaneTools, connect: [app names]}`, no auth, and `devLogin: {username, email, through: "accounts" \| "notable"}` with `NOTABLE_DEV_LOGIN`. The PWA shows "Sign in with humane tools" when `humaneTools`, "Dev login" when `devLogin`. |
| `GET /api/dev-login` | With `NOTABLE_DEV_LOGIN` and the accounts provider: `302` to the provider's dev login, which comes back to `/api/oidc/start`. `404` otherwise. |
| `POST /api/dev-login` | With `NOTABLE_DEV_LOGIN`: `200 {token, username: "dev"}` and sets the cookie, as login does. `404` otherwise. |
| `GET /api/oidc/start` | `302` to the accounts provider (code flow with PKCE; a state cookie binds it to this browser). `404` without `NOTABLE_ACCOUNTS_URL`. |
| `GET /api/oidc/callback` | The provider's redirect back. Signs the browser in (session cookie, `302` to `/`) or finishes an app's connect; a failure goes to `/?login_error=<code>` (`SIGN_IN_ERRORS` in `src/server.ts`; the PWA shows a fixed text per code). |
| `GET /api/connect?client&redirect_uri&state&code_challenge&code_challenge_method=S256` | An app (Flow) connects to the account of whoever signs in to humane tools in this browser: `302` to the provider, whose redirect back shows a consent page ("Connect Flow to your Notable library?"); a failed sign-in goes to `redirect_uri?error&state` at once. An unregistered app or redirect URL gets `400` and no redirect. |
| `POST /api/connect/consent` (form: `ask`, `decision`) | The consent page's form. Only from this origin, with the page's one-time `ask` token, in the browser the page was shown in (a `SameSite=Strict` cookie): `303` to `redirect_uri?code&state` for `decision=connect`, to `?error=access_denied&state` otherwise; `400` when the ask expired or doesn't match. |
| `POST /api/connect/token {code, code_verifier, redirect_uri, client}` | `200 {token, username}`: a session token, as login returns. The code works once, within a minute, with the verifier whose S256 the connect named. |
| `GET /api/me` | `{username, libraryDocUrl, maxBlobBytes}`. The library doc is created on first use. Clients check `maxBlobBytes` before uploading; the server's `413` still decides. |
| `PUT /api/blobs/<sha256>` | `201`. The server streams the body to disk and verifies the hash. Returns `400` on a mismatch and `413` over the limit. |
| `GET`/`HEAD /api/blobs/<sha256>` | The file, with `immutable` caching. Served as `application/octet-stream` with `CSP: sandbox` and `nosniff`, so uploaded bytes never run on this origin. A file you don't own returns `404`, the same as a missing one. |
| `GET /sync` (WebSocket) | automerge-repo protocol v1. Returns `401` without a session. |
| `POST /share-target` | `303` to `/?share=unavailable`. The PWA's service worker answers this Web Share Target POST; the server sees it only before the worker is installed. |
| any other `GET`/`HEAD` | With `NOTABLE_STATIC_DIR`: the file, or `index.html` for paths without an extension (client routes). `/assets/*` is `immutable`; everything else, including `index.html` and `sw.js`, is `no-cache`. HTML carries a strict CSP (`script-src 'self' 'wasm-unsafe-eval'`, no `eval`). Paths that resolve outside the directory are `404`. |

The file store keeps one copy per content. Uploading content that already exists only adds you as
an owner.

## humane tools sign-in

With `NOTABLE_HT_URL` set, an account can also sign in with a humane tools (HT) account: the
email and password of Todos' auth server (Better Auth). Usernames can't contain `@`, so an email
in the login form always means HT. The clients need nothing new.

- The server posts the credentials to HT's `sign-in/email` and, if HT accepts them, issues an
  ordinary Notable session for the linked account. Android and the PWA then work exactly as after
  a password login.
- HT is asked only at login. An HT outage blocks new email logins, never existing sessions or
  password logins.
- HT's own session from that sign-in is signed out at once. Ending HT sessions or changing the HT
  password therefore doesn't end Notable sessions; use `notable-admin sessions revoke`.
- No HT account gets in on its own, even with open signup: `NOTABLE_HT_LINKS` lists the links
  (`humaneToolsLinks` in the NixOS module). It is the whole set, applied at every start; accounts
  left out lose their link, and names without an account are logged and skipped. A link's first
  sign-in records HT's user id, and later sign-ins match on that id, so an email change at HT
  keeps working. Changing a link's email forgets the id.
- The request carries no cookies and no Fetch Metadata, so Better Auth skips its origin check.
  HT needn't list this server in its `trustedOrigins`.
- Failed email logins count toward the same rate limits as password logins. HT also limits
  sign-ins to 5 a minute, shared by every caller from this server.

### Through the accounts provider

With `NOTABLE_ACCOUNTS_URL` set, the login page also offers **Sign in with humane tools**: the
browser goes to the humane.tools accounts provider (ht's ADR-005), which returns a code
silently when the browser is signed in there. The server swaps the code (with its client secret
and the PKCE verifier) for tokens, checks the HS256 ID token (aud, exp, nonce, signature) and asks
userinfo for the email. The account is found exactly as for an email login: by the provider's
`sub`, which is the humane tools user id, or by the linked email the first time, which needs the
provider to say the address is verified (`email_verified: true`). Then it issues an
ordinary Notable session and keeps no provider tokens, so signing out at humane tools doesn't end
Notable sessions (as before).

Apps that read Notable for someone (Flow, `~/projects/hotlustre`) **connect** the same way
without becoming provider clients themselves: the app's server sends the browser to
`/api/connect` with a PKCE challenge, Notable sends it on to the provider, and back at its own
callback Notable asks the person, on a page of its own, whether the app may have their library.
Only after they click Connect does the app get a one-time code, which its server swaps for a
session token at `POST /api/connect/token`. The click is needed because any page can send a
browser to `/api/connect` and the provider signs in silently: without it, a page could have a
code sent to a registered `http://localhost` URL, where whatever listens on that port of the
person's computer would get it, along with the page's own PKCE challenge. The page can't be framed
and has no scripts; its form carries a one-time token and counts only from this origin, in the
browser the page was shown in. Each app is listed in `NOTABLE_CONNECT_CLIENTS` with its exact
redirect URLs; nothing is ever sent to another URL. Flows in progress and codes live in memory
(`src/flows.ts`): a restart only means signing in again.

## Links bridge (Readings)

With `NOTABLE_LINKS_BRIDGE_SECRET`, Links (haglobah/media-inbox) can send a link to Notable
("Read on the Boox"), and ratings sync both ways, newest wins (`src/linksBridge.ts`). Both
directions carry `Authorization: Bearer <secret>` and `x-account-sub: <humane.tools user id>`;
the account is the one whose `ht_user_id` matches (recorded at its first sign-in through humane
tools), never found by email. Errors: `401 invalid_token`, `400 missing_sub`, `404 unknown_account`.

| Request | Result |
|---|---|
| `GET /api/links-bridge/account` | `{username}` |
| `POST /api/links-bridge/documents {workId, url, title, rating?, ratedAt?}` | Fetches `url`. A PDF (or EPUB) is stored as it is; an HTML page's article (Readability) becomes a one-chapter EPUB with its images, laid out like every EPUB here (446 × 595 pt, 12 pt). The file is the account's; the entry (with `sourceUrl`, `linksWorkId`, the rating) goes into the root folder "Links", made when missing. `201 {entryId, created: true}`; `200 {…, created: false}` when the work's entry exists (in the trash too). `422 {error: "unfetchable"}` (the fetch failed or was refused) or `"unsupported"` (no PDF, EPUB or readable article). `429` after 30 fetches per account and hour. |
| `POST /api/links-bridge/readings {workId, rating, ratedAt, finishedAt?}` | The rating counts only when `ratedAt` (ms) is newer than the entry's; `finishedAt`, when present, is taken as sent. `200 {applied}`, `404 no_entry`. |

Fetching URLs someone else chose (`src/safeFetch.ts`): only http(s) on ports 80 and 443, every
address of the name must be public (no loopback, private, link-local, CGNAT, multicast or mapped
ranges) and the socket connects to the address that was checked; at most five redirects, each
checked; 30 s for the page, 90 s for the whole document, 5 MiB per image and 20 MiB for all; two
fetches at a time. The EPUB keeps only allowlisted elements and attributes: no scripts, styles,
frames, forms or handlers.

Outgoing: when an entry sent from Links changes its rating or `finishedAt` here (the Boox, the
PWA), `{workId, rating, ratedAt, finishedAt}` goes to `NOTABLE_LINKS_WORKER_URL`
`/api/notable-bridge/readings` (`ratedAt` 0 for an entry never rated). A failed push waits in
`links_push` and is retried with backoff (30 s doubling to 6 h, given up after 60 tries); a 4xx
other than 408/429 drops it. `links_entries` keeps each entry's last reading, so a change is pushed
once and what came from Links is never pushed back. Writers that rate set `ratedAt`
(`setRating`); for those that don't yet (the Boox app), the server stamps it when it sees a rating
change without one. Only the library entries a change's patches touch are looked at.

The package grew from 56 to about 100 MiB with MuPDF (page counts), Readability, linkedom and
fflate; MuPDF is loaded only on the first document.
## Dev login

For trying changes locally (ADR-003): `NOTABLE_DEV_LOGIN=1` signs in the account `dev` with one
click, made on first start and linked to the accounts provider's dev account dev@humane.test (ht's
ADR-009). With the provider, the button goes through humane.tools' own dev login and back, so the
browser is signed in there too, as in Todos, Mail and Links; without one, or from a script, `POST
/api/dev-login` signs in here.

`web/dev.sh` runs the pipeline: ht's Todos backend from a checkout beside this one (`HT_DIR`,
default `../ht`, with `apps/todos` installed) as the provider with dev login on and Notable as its
`notable` client, this server, and the PWA at http://localhost:5173. State is in `web/.dev/`.

```sh
web/dev.sh                          # then open http://localhost:5173, click "Dev login"
NOTABLE_DEV_API_PORT=3031 web/dev.sh  # when 3030 is taken (also NOTABLE_DEV_PORT, NOTABLE_DEV_ACCOUNTS_PORT)
```

## Isolation design

Accounts must never see each other's documents. Two independent layers enforce this, and each one
alone passes the isolation tests. That was checked by disabling one layer at a time; with both
disabled, four tests fail.

1. **`src/syncAdapter.ts`** replaces automerge-repo's `WebSocketServerAdapter`. The stock adapter
   trusts the peer id a client announces in `join`. A second client announcing the same id takes
   over the first socket and receives its traffic. Here each socket is authenticated at upgrade
   time, and its peer id is bound to the account:
   - **Peer ids:** another account's live peer id is refused. The same account reconnecting
     replaces its stale socket. A socket can't switch peer ids. After the handshake, every message
     must carry the socket's own peer id as `senderId` and the server's as `targetId`.
   - **Inbound:** every message with a `documentId` (`sync`, `request`, `ephemeral`,
     `doc-unavailable`) is checked against `doc_owners`.
   - **New docs:** an unknown doc is claimed by the first account that sends a `sync` for it, which
     means it has the doc. A `request` never claims anything; the server answers
     `doc-unavailable`, exactly as for a doc owned by someone else, so nothing leaks.
   - **Remote-heads gossip:** `remote-subscription-change` and `remote-heads-changed` are dropped,
     because the server doesn't enable that gossip. Unknown message types are dropped too.
   - **Outbound:** every message is checked against the target peer's account before it is sent.
2. **`Repo` `shareConfig`** on the server: `announce` is always false, and `access` repeats the
   ownership check for the peer's current account.

Revoked sessions lose their sockets: immediately on logout, or within 30 seconds when revoked via
the CLI or by expiry.

Known limits:
- Doc ids are 128-bit random. Claim-on-first-sync assumes nobody learns a doc's id before its owner
  first syncs it.
- There are no per-account quotas yet.

## Admin CLI

```
notable-admin user add <name>         # password on stdin (no echo on a TTY)
notable-admin user passwd <name>      # also logs the user out everywhere
notable-admin user del <name>         # type the name to confirm
notable-admin user list
notable-admin sessions revoke <name>
```

From a checkout, run `node src/cli.ts …` instead.

The CLI works on the same database as a running server. Changes apply on the server's next
request.

**Deleting a user** removes the account, its sessions and its ownership records. Its docs become
tombstones. A tombstoned id can never be claimed again, so nobody who learned a URL can take over
the server's copy. The server's garbage collection (on start, and every 6 hours) then deletes the
tombstoned docs and every file nobody owns. Devices keep their local copies.

## Deployment

`web/flake.nix` provides:

| Output | What |
|---|---|
| `packages.<system>.notable-server` | `notable-server` and `notable-admin`, on Node 24 (slim) |
| `packages.<system>.notable-server-image` | OCI image (`docker load < result`) |
| `nixosModules.default` | `services.notable-server` |
| `checks.<system>.vm` | NixOS VM test: admin CLI, login, library doc, files, sync upgrade, restart |

The closure is about 290 MiB, almost all of it Node. The package itself is 56 MiB. 46 MiB of that is
`@automerge/automerge`, which ships the same 3.6 MiB WASM file in six builds. With
`nix.optimise.automatic`, identical files are hard-linked, so it costs about one copy on disk.

### NixOS

```nix
{
  inputs.notable.url = "github:haglobah/notable?dir=web";
  # in the host configuration:
  imports = [ inputs.notable.nixosModules.default ];
  services.notable-server = {
    enable = true;
    publicOrigin = "https://notable.example.org";
    trustProxy = true; # behind the reverse proxy below
  };
}
```

| Option | Default | Meaning |
|---|---|---|
| `listenAddress`, `port` | `127.0.0.1`, `3030` | Where the server listens |
| `stateDir` | `/var/lib/notable` | Everything to back up |
| `publicOrigin` | `null` | Set it in production; see `NOTABLE_PUBLIC_ORIGIN` |
| `openSignup` | `false` | Allow `POST /api/signup` |
| `humaneToolsUrl` | `null` | See `NOTABLE_HT_URL` |
| `humaneToolsLinks` | `{}` | See `NOTABLE_HT_LINKS` |
| `trustProxy` | `false` | Use `X-Forwarded-For` for rate limiting |
| `maxBlobSizeMiB` | `512` | Upload limit |
| `environment` | `{}` | Other `NOTABLE_*` variables |
| `user`, `group` | `notable` | Service account |

The module installs `notable-admin` system-wide. Run as root, it switches to the service user and
uses the service's settings:

```sh
notable-admin user add alice   # then type the password
```

The service runs hardened: no capabilities, a read-only system, a private `/tmp` and a syscall
filter. `systemd-analyze security` rates it 1.4.

### Reverse proxy

The server speaks plain HTTP. Terminate TLS in front of it and pass WebSocket upgrades through.

Caddy:

```
notable.example.org {
	request_body {
		max_size 512MB
	}
	reverse_proxy 127.0.0.1:3030
}
```

nginx:

```nginx
location / {
    proxy_pass http://127.0.0.1:3030;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 1h;
    client_max_body_size 512m;
}
```

Caddy sets `X-Forwarded-For` and handles upgrades on its own.

### Container

```sh
nix build github:haglobah/notable?dir=web#notable-server-image && docker load < result
docker run -d --name notable -v notable:/var/lib/notable -p 127.0.0.1:3030:3030 \
  -e NOTABLE_PUBLIC_ORIGIN=https://notable.example.org -e NOTABLE_TRUST_PROXY=1 \
  notable-server:0.1.0
docker exec -i notable notable-admin user add alice
```

The image runs as uid 1000. State lives in the `/var/lib/notable` volume.

## Tests

`npm test` runs real automerge-repo clients over real WebSockets against a server on an ephemeral
port. `test/helpers.ts` has a small header-capable client adapter that mirrors what Android does.
