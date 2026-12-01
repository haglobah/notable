import { test, describe, before, after } from "node:test"
import assert from "node:assert/strict"
import { createServer, type Server } from "node:http"
import { gzipSync } from "node:zlib"
import { FetchFailure, isBlockedAddress, safeFetch } from "../src/safeFetch.ts"

const code = async (p: Promise<unknown>) => {
  try {
    await p
    return "ok"
  } catch (e) {
    assert.ok(e instanceof FetchFailure, String(e))
    return e.code
  }
}

test("private, loopback, link-local and mapped addresses are blocked; public ones are not", () => {
  for (const a of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1",
    "::1", "::", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:7f00:1", "0:0:0:0:0:ffff:7f00:1", "fd00::1", "fe80::1", "ff02::1", "64:ff9b::7f00:1", "not an ip"]) {
    assert.equal(isBlockedAddress(a), true, a)
  }
  for (const a of ["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111", "::ffff:93.184.216.34"]) assert.equal(isBlockedAddress(a), false, a)
})

describe("without allowPrivate", () => {
  const o = { maxBytes: 1024, timeoutMs: 2000 }
  test("an address literal or a name of this machine is refused before connecting", async () => {
    assert.equal(await code(safeFetch("http://127.0.0.1/", o)), "blocked")
    assert.equal(await code(safeFetch("http://[::1]/", o)), "blocked")
    assert.equal(await code(safeFetch("http://169.254.169.254/latest/meta-data/", o)), "blocked")
    assert.equal(await code(safeFetch("http://localhost/", o)), "blocked")
  })
  test("only http(s) on the standard ports, without credentials", async () => {
    assert.equal(await code(safeFetch("file:///etc/passwd", o)), "bad_url")
    assert.equal(await code(safeFetch("ftp://example.org/", o)), "bad_url")
    assert.equal(await code(safeFetch("https://user:pw@example.org/", o)), "bad_url")
    assert.equal(await code(safeFetch("http://example.org:8080/", o)), "blocked")
    assert.equal(await code(safeFetch("not a url", o)), "bad_url")
  })
})

describe("against a local server (allowPrivate)", () => {
  let server: Server
  let base = ""
  before(async () => {
    server = createServer((req, res) => {
      const path = req.url ?? "/"
      if (path === "/ok") return void res.end("hello")
      if (path.startsWith("/hop/")) {
        const n = Number(path.slice(5))
        res.writeHead(302, { location: n > 0 ? `/hop/${n - 1}` : "/ok" })
        return void res.end()
      }
      if (path === "/to-file") { res.writeHead(301, { location: "file:///etc/passwd" }); return void res.end() }
      if (path === "/big") { res.writeHead(200, { "content-length": "5000" }); return void res.end("x".repeat(5000)) }
      if (path === "/stream") { res.writeHead(200); res.write("x".repeat(800)); res.write("x".repeat(800)); return void res.end() }
      if (path === "/bomb") { res.writeHead(200, { "content-encoding": "gzip" }); return void res.end(gzipSync(Buffer.alloc(1_000_000))) }
      if (path === "/gzip") { res.writeHead(200, { "content-encoding": "gzip", "content-type": "text/html; charset=utf-8" }); return void res.end(gzipSync("<p>hi</p>")) }
      if (path === "/slow") return // never answers
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  })
  after(() => { server.closeAllConnections(); server.close() })

  const o = { maxBytes: 1024, timeoutMs: 2000, allowPrivate: true }
  test("follows up to five redirects, each checked", async () => {
    const f = await safeFetch(`${base}/hop/4`, o)
    assert.equal(f.body.toString(), "hello")
    assert.equal(f.url, `${base}/ok`)
    assert.equal(await code(safeFetch(`${base}/hop/5`, o)), "http")
    assert.equal(await code(safeFetch(`${base}/to-file`, o)), "bad_url")
  })
  test("caps the body, declared or streamed, and after decompression", async () => {
    assert.equal(await code(safeFetch(`${base}/big`, o)), "too_large")
    assert.equal(await code(safeFetch(`${base}/stream`, o)), "too_large")
    assert.equal(await code(safeFetch(`${base}/bomb`, o)), "too_large")
    const g = await safeFetch(`${base}/gzip`, o)
    assert.equal(g.body.toString(), "<p>hi</p>")
    assert.equal(g.contentType, "text/html; charset=utf-8")
  })
  test("gives up at the deadline, and on an error status", async () => {
    const t0 = Date.now()
    assert.equal(await code(safeFetch(`${base}/slow`, { ...o, timeoutMs: 300 })), "timeout")
    assert.ok(Date.now() - t0 < 1500)
    assert.equal(await code(safeFetch(`${base}/missing`, o)), "http")
  })
})
