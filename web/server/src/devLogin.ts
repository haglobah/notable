/*
 * Dev login (NOTABLE_DEV_LOGIN): one click signs in a fixed account, `dev`, for trying changes and
 * showing them on a local server. With the accounts provider it goes through humane.tools' own dev
 * login (ht's ADR-009), whose account dev@humane.test this one is linked to, so the browser is
 * signed in there too, as in Todos, Mail and Links. Local development only: refused unless every
 * URL the server is configured with is plain http on this machine.
 */
import { randomBytes } from "node:crypto"
import type { Config } from "./config.ts"
import type { Accounts, User } from "./accounts.ts"

export const DEV_USERNAME = "dev"
/** ht's DEV_LOGIN_EMAIL: the provider's dev account. */
export const DEV_EMAIL = "dev@humane.test"

const localHost = (hostname: string) => ["localhost", "127.0.0.1", "[::1]"].includes(hostname) || hostname.endsWith(".localhost")

/** Throws unless every URL of `config` is http on localhost, 127.0.0.1 or *.localhost. */
export function assertDevLoginLocal(config: Pick<Config, "publicOrigin" | "htUrl" | "accounts">) {
  const urls = { NOTABLE_PUBLIC_ORIGIN: config.publicOrigin, NOTABLE_HT_URL: config.htUrl, NOTABLE_ACCOUNTS_URL: config.accounts?.url ?? null }
  const remote = Object.entries(urls).filter(([, url]) => {
    if (url === null) return false
    const u = new URL(url)
    return u.protocol !== "http:" || !localHost(u.hostname)
  })
  if (remote.length) throw new Error(`NOTABLE_DEV_LOGIN is for local development only; not local: ${remote.map(([name, url]) => `${name} ${url}`).join(", ")}`)
}

/** NOTABLE_HT_LINKS with the dev account's link to the provider's dev account. */
export function withDevLink(links: Map<string, string>): Map<string, string> {
  const named = links.get(DEV_USERNAME)
  const holder = [...links].find(([, email]) => email === DEV_EMAIL)?.[0]
  if ((named !== undefined && named !== DEV_EMAIL) || (holder !== undefined && holder !== DEV_USERNAME))
    throw new Error(`NOTABLE_DEV_LOGIN links ${DEV_USERNAME}=${DEV_EMAIL}; NOTABLE_HT_LINKS links them otherwise`)
  return new Map([...links, [DEV_USERNAME, DEV_EMAIL]])
}

/** The dev account, made on first start with a password nobody knows (it signs in by the button). */
export async function devAccount(accounts: Accounts): Promise<User> {
  return accounts.userByName(DEV_USERNAME) ?? accounts.createUser(DEV_USERNAME, randomBytes(24).toString("hex"))
}
