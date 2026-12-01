import { test, describe, before, after } from "node:test"
import assert from "node:assert/strict"
import { startHarness, type Harness } from "./helpers.ts"
import { configFromEnv, parseHtLinks } from "../src/config.ts"
import { withDevLink } from "../src/devLogin.ts"

// Dev login (src/devLogin.ts) without the accounts provider; through it: oidc.test.ts.

const devLogin = (h: Harness, headers: Record<string, string> = {}) => fetch(`${h.base}/api/dev-login`, { method: "POST", headers })

describe("dev login on a server of its own", () => {
  let h: Harness
  before(async () => (h = await startHarness({ devLogin: true })))
  after(() => h.close())

  test("the login form offers it, signing in here", async () => {
    const r = await (await fetch(`${h.base}/api/login-methods`)).json()
    assert.deepEqual(r.devLogin, { username: "dev", email: "dev@humane.test", through: "notable" })
  })

  test("one request gives a session for dev, with its library", async () => {
    const res = await devLogin(h)
    assert.equal(res.status, 200)
    const { token, username } = await res.json()
    assert.equal(username, "dev")
    assert.match(res.headers.get("set-cookie")!, /^notable_session=/)
    const me = await fetch(`${h.base}/api/me`, { headers: { authorization: `Bearer ${token}` } })
    assert.equal((await me.json()).username, "dev")
  })

  test("a page of another origin can't sign a browser in", async () => {
    assert.equal((await devLogin(h, { origin: "http://evil.localhost:1" })).status, 403)
  })

  test("there is no going through a provider the server doesn't have", async () => {
    assert.equal((await fetch(`${h.base}/api/dev-login`, { redirect: "manual" })).status, 404)
  })
})

describe("dev login off", () => {
  let h: Harness
  before(async () => (h = await startHarness()))
  after(() => h.close())

  test("nothing offers it and nothing answers", async () => {
    const r = await (await fetch(`${h.base}/api/login-methods`)).json()
    assert.equal("devLogin" in r, false)
    assert.equal((await devLogin(h)).status, 404)
    assert.equal((await fetch(`${h.base}/api/dev-login`, { redirect: "manual" })).status, 404)
    assert.equal(h.server.accounts.userByName("dev"), null)
  })
})

describe("dev login's configuration", () => {
  const env = { NOTABLE_STATE_DIR: "/tmp/x", NOTABLE_DEV_LOGIN: "1" }
  const secret = "s".repeat(40)

  test("only with every URL local", () => {
    assert.equal(configFromEnv(env).devLogin, true)
    assert.equal(configFromEnv({ ...env, NOTABLE_PUBLIC_ORIGIN: "http://notable.localhost:5173", NOTABLE_ACCOUNTS_URL: "http://localhost:3036", NOTABLE_OIDC_CLIENT_SECRET: secret }).devLogin, true)
    assert.throws(() => configFromEnv({ ...env, NOTABLE_PUBLIC_ORIGIN: "https://notable.example.org" }), /local development only/)
    assert.throws(() => configFromEnv({ ...env, NOTABLE_PUBLIC_ORIGIN: "http://notable.example.org" }), /local development only/)
    assert.throws(() => configFromEnv({ ...env, NOTABLE_PUBLIC_ORIGIN: "http://localhost:5173", NOTABLE_ACCOUNTS_URL: "https://accounts.humane.tools", NOTABLE_OIDC_CLIENT_SECRET: secret }), /NOTABLE_ACCOUNTS_URL/)
    assert.throws(() => configFromEnv({ ...env, NOTABLE_HT_URL: "https://todos.humane.tools" }), /NOTABLE_HT_URL/)
  })

  test("a server started with a remote URL refuses it too", async () => {
    await assert.rejects(startHarness({ devLogin: true, publicOrigin: "https://notable.example.org" }), /local development only/)
  })

  test("dev is linked to the provider's dev account, beside the other links", () => {
    assert.deepEqual([...withDevLink(parseHtLinks("beat=beat@example.org"))], [["beat", "beat@example.org"], ["dev", "dev@humane.test"]])
    assert.throws(() => withDevLink(parseHtLinks("beat=dev@humane.test")))
    assert.throws(() => withDevLink(parseHtLinks("dev=someone@example.org")))
  })
})
