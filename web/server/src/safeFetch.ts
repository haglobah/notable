/*
 * Fetching a URL someone else chose (Readings: Links sends a link, the server makes a document of
 * it). The server must not become a way into the networks it sits in, nor be tied up by a slow or
 * endless answer, so:
 * - only http and https, on ports 80 and 443;
 * - every address a name resolves to must be public (no loopback, private, link-local, CGNAT,
 *   multicast, documentation or mapped ranges); the connection goes to the address that was
 *   checked, so a second DNS answer can't swap in another one;
 * - redirects are followed by hand, at most five, each one checked the same way;
 * - the whole fetch has a deadline, and the body (after decompression) a byte cap.
 * `allowPrivate` lifts the address and port rules, for tests and local previews only.
 */
import { request as httpRequest, type IncomingMessage } from "node:http"
import { request as httpsRequest } from "node:https"
import { lookup } from "node:dns/promises"
import { BlockList, isIP, type LookupFunction } from "node:net"
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib"
import type { Readable } from "node:stream"

export type FetchFailureCode = "bad_url" | "blocked" | "timeout" | "too_large" | "http" | "network"

export class FetchFailure extends Error {
  code: FetchFailureCode
  status?: number
  constructor(code: FetchFailureCode, message: string, status?: number) {
    super(message)
    this.code = code
    this.status = status
  }
}

export type FetchOptions = {
  maxBytes: number
  /** For the whole fetch, redirects and body included. */
  timeoutMs: number
  allowPrivate?: boolean
  accept?: string
  signal?: AbortSignal
}

export type Fetched = { url: string; status: number; contentType: string; body: Buffer }

const MAX_REDIRECTS = 5
const USER_AGENT = "Mozilla/5.0 (compatible; Notable/1.0; +https://github.com/haglobah/notable)"

const blocked = new BlockList()
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, prefix, "ipv4")
for (const [net, prefix] of [
  // IPv4-mapped addresses (::ffff:0:0/96) are judged by the IPv4 address inside, in isBlockedAddress.
  ["::", 128], ["::1", 128], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 23],
  ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) blocked.addSubnet(net, prefix, "ipv6")

/** True when [address] (an IP literal) is not a public unicast address. */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 0) return true
  if (family === 6) {
    // ::ffff:a.b.c.d and the like: judge the IPv4 address inside.
    const dotted = /^(?:0{0,4}:){0,5}:?ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
    if (dotted) return isBlockedAddress(dotted[1])
    const hex = /^(?:0{0,4}:){0,5}:?ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address)
    if (hex) {
      const [hi, lo] = [parseInt(hex[1], 16), parseInt(hex[2], 16)]
      return isBlockedAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`)
    }
    return blocked.check(address, "ipv6")
  }
  return blocked.check(address, "ipv4")
}

function checkUrl(raw: string, allowPrivate: boolean): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new FetchFailure("bad_url", "not a URL")
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new FetchFailure("bad_url", `${url.protocol} URLs can't be fetched`)
  if (url.username || url.password) throw new FetchFailure("bad_url", "URLs with credentials can't be fetched")
  if (!allowPrivate && url.port && url.port !== (url.protocol === "https:" ? "443" : "80")) throw new FetchFailure("blocked", `port ${url.port} is not allowed`)
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1")
  if (!allowPrivate && isIP(host) && isBlockedAddress(host)) throw new FetchFailure("blocked", `${host} is not a public address`)
  return url
}

/**
 * The resolver the socket uses: every address the name has must be public, and the socket gets
 * the one checked here (no second lookup that could answer differently).
 */
const guardedLookup = (allowPrivate: boolean): LookupFunction => (hostname, options, callback) => {
  lookup(hostname, { all: true, verbatim: true }).then(addresses => {
    const bad = addresses.find(a => isBlockedAddress(a.address))
    if (!allowPrivate && bad) throw new FetchFailure("blocked", `${hostname} resolves to ${bad.address}, not a public address`)
    if (!addresses.length) throw new FetchFailure("network", `${hostname} has no address`)
    if (options.all) callback(null, addresses)
    else callback(null, addresses[0].address, addresses[0].family)
  }).catch(e => callback(e instanceof FetchFailure ? e : Object.assign(new Error(`${hostname}: ${(e as Error).message}`), { code: (e as NodeJS.ErrnoException).code }), "", 4))
}

function once(url: URL, o: FetchOptions, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const request = url.protocol === "https:" ? httpsRequest : httpRequest
    const req = request(url, {
      method: "GET",
      signal,
      lookup: guardedLookup(o.allowPrivate ?? false),
      headers: {
        "user-agent": USER_AGENT,
        accept: o.accept ?? "*/*",
        "accept-encoding": "gzip, deflate, br",
        "accept-language": "en, de;q=0.8, *;q=0.5",
      },
    }, resolve)
    req.on("error", reject)
    req.end()
  })
}

/** The body, decompressed, up to [maxBytes]. */
async function readCapped(res: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const declared = Number(res.headers["content-length"])
  const encoding = String(res.headers["content-encoding"] ?? "identity").trim().toLowerCase()
  if (encoding === "identity" && Number.isFinite(declared) && declared > maxBytes) {
    res.destroy()
    throw new FetchFailure("too_large", `the answer is ${declared} bytes, more than ${maxBytes}`)
  }
  const stream: Readable = encoding === "gzip" || encoding === "x-gzip" ? res.pipe(createGunzip())
    : encoding === "deflate" ? res.pipe(createInflate())
      : encoding === "br" ? res.pipe(createBrotliDecompress())
        : res
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of stream) {
      size += (chunk as Buffer).length
      if (size > maxBytes) throw new FetchFailure("too_large", `the answer is more than ${maxBytes} bytes`)
      chunks.push(chunk as Buffer)
    }
  } finally {
    res.destroy()
    if (stream !== res) stream.destroy()
  }
  return Buffer.concat(chunks)
}

export async function safeFetch(raw: string, o: FetchOptions): Promise<Fetched> {
  const deadline = AbortSignal.timeout(o.timeoutMs)
  const signal = o.signal ? AbortSignal.any([deadline, o.signal]) : deadline
  let url = checkUrl(raw, o.allowPrivate ?? false)
  try {
    for (let hop = 0; ; hop++) {
      const res = await once(url, o, signal)
      const status = res.statusCode ?? 0
      if ([301, 302, 303, 307, 308].includes(status)) {
        res.resume()
        const location = res.headers.location
        if (!location) throw new FetchFailure("http", `redirect ${status} without a location`, status)
        if (hop >= MAX_REDIRECTS) throw new FetchFailure("http", "too many redirects", status)
        url = checkUrl(new URL(location, url).toString(), o.allowPrivate ?? false)
        continue
      }
      if (status < 200 || status > 299) {
        res.resume()
        throw new FetchFailure("http", `the server answered ${status}`, status)
      }
      const body = await readCapped(res, o.maxBytes)
      return { url: url.toString(), status, contentType: String(res.headers["content-type"] ?? "").toLowerCase(), body }
    }
  } catch (e) {
    if (e instanceof FetchFailure) throw e
    if (deadline.aborted) throw new FetchFailure("timeout", `no full answer within ${Math.round(o.timeoutMs / 1000)} s`)
    if ((e as Error).name === "AbortError") throw new FetchFailure("timeout", "cancelled")
    const cause = (e as { cause?: unknown }).cause
    if (cause instanceof FetchFailure) throw cause
    throw new FetchFailure("network", (e as Error).message)
  }
}
