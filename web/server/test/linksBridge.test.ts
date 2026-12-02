/*
 * Readings: the Links bridge (src/linksBridge.ts). A fake Links worker records what Notable pushes;
 * a local site serves the documents Links sends.
 */
import { test, describe, before, after } from "node:test"
import assert from "node:assert/strict"
import { createServer, type IncomingMessage, type Server } from "node:http"
import { unzipSync, strFromU8 } from "fflate"
import * as mupdf from "mupdf"
import type { AutomergeUrl } from "@automerge/automerge-repo"
import { notebookEntryValue, readLibrary, readNotebook } from "@notable/schema"
import { startServer } from "../src/server.ts"
import { startHarness, userWithToken, clientRepo, waitFor, shutdown, type Harness } from "./helpers.ts"

const SECRET = "s".repeat(40)
const SUB = "ht-user-1"

type D = Record<string, any>
type Pushed = { headers: IncomingMessage["headers"]; body: any }

function pdf(pages: number): Buffer {
  const doc = new mupdf.PDFDocument()
  for (let i = 0; i < pages; i++) doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, {}, ""))
  return Buffer.from(doc.saveToBuffer("").asUint8Array())
}

function png(): Buffer {
  const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 4, 4], false)
  pix.clear(200)
  return Buffer.from(pix.asPNG())
}

const ARTICLE = `<!doctype html><html lang="en"><head><title>A long essay | Example</title>
<meta name="author" content="Ada Writer"><meta property="og:site_name" content="Example Mag">
<script>window.evil = 1</script></head><body><nav><a href="/">Home</a></nav>
<article><h1>A long essay</h1>
<p onclick="steal()">${"The quick brown fox jumps over the lazy dog, again and again. ".repeat(60)}</p>
<figure><img src="/pic.png" alt="a picture"><figcaption>The picture</figcaption></figure>
<iframe src="https://ads.example/"></iframe>
<p>${"Another paragraph with more words to read on the tablet. ".repeat(60)}</p>
<p><a href="javascript:alert(1)">bad link</a> and <a href="/more">a good one</a></p>
</article><footer>Footer</footer></body></html>`

const api = (h: Harness, path: string, body?: unknown, headers: Record<string, string> = { authorization: `Bearer ${SECRET}`, "x-account-sub": SUB }) =>
  fetch(`${h.base}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

describe("the Links bridge", () => {
  let h: Harness
  let site: Server, worker: Server
  let siteBase = "", workerBase = ""
  const hits = new Map<string, number>()
  const pushed: Pushed[] = []
  let workerStatus = 200
  let token = ""
  let libraryUrl: AutomergeUrl

  before(async () => {
    site = createServer((req, res) => {
      const path = req.url ?? "/"
      hits.set(path, (hits.get(path) ?? 0) + 1)
      if (path === "/paper.pdf") { res.writeHead(200, { "content-type": "application/pdf" }); return void res.end(pdf(3)) }
      if (path === "/essay") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); return void res.end(ARTICLE) }
      if (path === "/pic.png") { res.writeHead(200, { "content-type": "image/png" }); return void res.end(png()) }
      if (path === "/data.json") { res.writeHead(200, { "content-type": "application/json" }); return void res.end("{}") }
      if (path === "/empty") { res.writeHead(200, { "content-type": "text/html" }); return void res.end("<html><body><p>Sign in</p></body></html>") }
      res.writeHead(404)
      res.end()
    })
    worker = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      if (req.url !== "/api/notable-bridge/readings") { res.writeHead(404); return void res.end() }
      pushed.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString()) })
      res.writeHead(workerStatus, { "content-type": "application/json" })
      res.end(JSON.stringify({ applied: true }))
    })
    for (const s of [site, worker]) await new Promise<void>(r => s.listen(0, "127.0.0.1", r))
    siteBase = `http://127.0.0.1:${(site.address() as { port: number }).port}`
    workerBase = `http://127.0.0.1:${(worker.address() as { port: number }).port}`
    h = await startHarness({ linksBridge: { secret: SECRET, workerUrl: workerBase } })
    token = await userWithToken(h, "beat")
    h.server.accounts.db.prepare("UPDATE users SET ht_user_id = ? WHERE username = 'beat'").run(SUB)
    const me = await (await fetch(`${h.base}/api/me`, { headers: { authorization: `Bearer ${token}` } })).json() as { libraryDocUrl: AutomergeUrl }
    libraryUrl = me.libraryDocUrl
  })
  after(async () => {
    await h.close()
    for (const s of [site, worker]) { s.closeAllConnections(); s.close() }
  })

  const library = async () => readLibrary((await h.server.repo.find<D>(libraryUrl)).doc())
  const libraryHandle = () => h.server.repo.find<D>(libraryUrl)

  test("calls need the secret and a linked humane.tools account", async () => {
    assert.deepEqual([(await api(h, "/api/links-bridge/account", undefined, {})).status, await (await api(h, "/api/links-bridge/account", undefined, {})).json()], [401, { error: "invalid_token" }])
    assert.equal((await api(h, "/api/links-bridge/account", undefined, { authorization: `Bearer ${"x".repeat(40)}`, "x-account-sub": SUB })).status, 401)
    // A session token is not the bridge secret.
    assert.equal((await api(h, "/api/links-bridge/account", undefined, { authorization: `Bearer ${token}`, "x-account-sub": SUB })).status, 401)
    const noSub = await api(h, "/api/links-bridge/account", undefined, { authorization: `Bearer ${SECRET}` })
    assert.deepEqual([noSub.status, await noSub.json()], [400, { error: "missing_sub" }])
    const unknown = await api(h, "/api/links-bridge/account", undefined, { authorization: `Bearer ${SECRET}`, "x-account-sub": "someone-else" })
    assert.deepEqual([unknown.status, await unknown.json()], [404, { error: "unknown_account" }])
    const ok = await api(h, "/api/links-bridge/account")
    assert.deepEqual([ok.status, await ok.json()], [200, { username: "beat" }])
  })

  let pdfEntry = ""
  test("a PDF link becomes a pdf entry in the folder Links, once per work", async () => {
    const res = await api(h, "/api/links-bridge/documents", { workId: "w-pdf", url: `${siteBase}/paper.pdf`, title: "A paper", rating: 7, ratedAt: 1_700_000_000_000 })
    assert.equal(res.status, 201)
    const { entryId, created } = await res.json() as { entryId: string; created: boolean }
    assert.equal(created, true)
    pdfEntry = entryId
    const lib = await library()
    const e = lib.notebooks[entryId]
    assert.equal(e.title, "A paper")
    assert.equal(e.source.kind, "pdf")
    assert.equal(e.pageCount, 3)
    assert.equal(e.sourceUrl, `${siteBase}/paper.pdf`)
    assert.equal(e.linksWorkId, "w-pdf")
    assert.equal(e.rating, 7)
    assert.deepEqual(e.ratedAt, new Date(1_700_000_000_000))
    assert.equal(lib.folders[e.folderId!].title, "Links")
    assert.equal(lib.folders[e.folderId!].parentId, null)
    // The file and the notebook doc are the account's.
    const blob = (e.source as { blob: string }).blob
    const got = await fetch(`${h.base}/api/blobs/${blob}`, { headers: { authorization: `Bearer ${token}` } })
    assert.equal(got.status, 200)
    assert.ok(Buffer.from(await got.arrayBuffer()).subarray(0, 5).toString() === "%PDF-")
    const nb = readNotebook((await h.server.repo.find<D>(e.docUrl as AutomergeUrl)).doc())
    assert.equal(nb.pageOrder.length, 3)
    assert.deepEqual(nb.pageOrder.map(id => nb.pages[id].background.type), ["pdf0", "pdf1", "pdf2"])
    const user = h.server.accounts.userByName("beat")!
    assert.ok(h.server.accounts.ownsDoc(e.docUrl.slice("automerge:".length), user.id))

    const again = await api(h, "/api/links-bridge/documents", { workId: "w-pdf", url: `${siteBase}/paper.pdf`, title: "A paper" })
    assert.equal(again.status, 200)
    assert.deepEqual(await again.json(), { entryId, created: false })
    assert.equal(hits.get("/paper.pdf"), 1, "not fetched again")
    // Nothing came from here, so nothing goes to Links.
    await h.server.links!.pushNow()
    assert.equal(pushed.length, 0)
  })

  test("an article becomes an EPUB in the Boox layout, with its images and without scripts", async () => {
    const res = await api(h, "/api/links-bridge/documents", { workId: "w-essay", url: `${siteBase}/essay`, title: "Essay (from Links)", rating: null, ratedAt: 0 })
    assert.equal(res.status, 201)
    const { entryId } = await res.json() as { entryId: string }
    const lib = await library()
    const e = lib.notebooks[entryId]
    assert.equal(e.title, "Essay (from Links)")
    assert.deepEqual(e.source.kind === "epub" && e.source.layout, { w: 446, h: 595, em: 12 })
    assert.ok(e.pageCount! >= 2)
    assert.deepEqual(e.meta?.authors, ["Ada Writer"])
    assert.equal(e.meta?.language, "en")
    assert.equal(e.folderId, lib.notebooks[pdfEntry].folderId, "the same Links folder")
    assert.ok(!("rating" in e) && !("ratedAt" in e))
    const blob = (e.source as { blob: string }).blob
    const epub = unzipSync(new Uint8Array(await (await fetch(`${h.base}/api/blobs/${blob}`, { headers: { authorization: `Bearer ${token}` } })).arrayBuffer()))
    assert.equal(Object.keys(epub)[0], "mimetype")
    const chapter = strFromU8(epub["OEBPS/article.xhtml"])
    assert.match(chapter, /The quick brown fox/)
    assert.match(chapter, /<img src="images\/1\.png" alt="a picture"\/>/)
    assert.ok(epub["OEBPS/images/1.png"].length > 0)
    for (const bad of ["<script", "onclick", "<iframe", "javascript:", "window.evil", "<nav"]) assert.ok(!chapter.includes(bad), bad)
    assert.match(chapter, new RegExp(`href="${siteBase}/more"`))
  })

  test("what can't be a document is refused with 422", async () => {
    const r1 = await api(h, "/api/links-bridge/documents", { workId: "w-json", url: `${siteBase}/data.json`, title: "data" })
    assert.deepEqual([r1.status, await r1.json()], [422, { error: "unsupported" }])
    const r2 = await api(h, "/api/links-bridge/documents", { workId: "w-gone", url: `${siteBase}/missing`, title: "gone" })
    assert.deepEqual([r2.status, await r2.json()], [422, { error: "unfetchable" }])
    const r3 = await api(h, "/api/links-bridge/documents", { workId: "w-empty", url: `${siteBase}/empty`, title: "wall" })
    assert.deepEqual([r3.status, await r3.json()], [422, { error: "unsupported" }])
    const r4 = await api(h, "/api/links-bridge/documents", { workId: "w-bad", url: "file:///etc/passwd", title: "x" })
    assert.deepEqual([r4.status, await r4.json()], [422, { error: "unfetchable" }])
    assert.equal((await api(h, "/api/links-bridge/documents", { url: `${siteBase}/paper.pdf` })).status, 400)
  })

  test("readings from Links: the newer rating wins, finishedAt is taken as sent, nothing is pushed back", async () => {
    const older = await api(h, "/api/links-bridge/readings", { workId: "w-pdf", rating: 3, ratedAt: 1_600_000_000_000 })
    assert.deepEqual(await older.json(), { applied: false })
    assert.equal((await library()).notebooks[pdfEntry].rating, 7)

    const newer = await api(h, "/api/links-bridge/readings", { workId: "w-pdf", rating: 9, ratedAt: 1_800_000_000_000, finishedAt: 1_800_000_100_000 })
    assert.deepEqual(await newer.json(), { applied: true })
    let e = (await library()).notebooks[pdfEntry]
    assert.equal(e.rating, 9)
    assert.deepEqual(e.ratedAt, new Date(1_800_000_000_000))
    assert.deepEqual(e.finishedAt, new Date(1_800_000_100_000))

    const unread = await api(h, "/api/links-bridge/readings", { workId: "w-pdf", rating: 9, ratedAt: 1_000, finishedAt: null })
    assert.deepEqual(await unread.json(), { applied: true })
    e = (await library()).notebooks[pdfEntry]
    assert.equal(e.finishedAt, null)
    assert.equal(e.rating, 9)

    const same = await api(h, "/api/links-bridge/readings", { workId: "w-pdf", rating: 9, ratedAt: 1_800_000_000_000 })
    assert.deepEqual(await same.json(), { applied: false })

    const none = await api(h, "/api/links-bridge/readings", { workId: "w-nothing", rating: 1, ratedAt: 1 })
    assert.deepEqual([none.status, await none.json()], [404, { error: "no_entry" }])
    assert.equal((await api(h, "/api/links-bridge/readings", { workId: "w-pdf", rating: 11, ratedAt: 1 })).status, 400)

    await new Promise(r => setTimeout(r, 50))
    await h.server.links!.pushNow()
    assert.equal(pushed.length, 0)
  })

  test("a rating on the tablet gets ratedAt stamped and goes to Links", async () => {
    const { repo } = clientRepo(h, token)
    const handle = await repo.find<D>(libraryUrl)
    const before = Date.now()
    // As the Boox app rates: rating only, no ratedAt.
    handle.change(d => { d.notebooks[pdfEntry].rating = 4 })
    const p = await waitFor(() => pushed.at(-1), "a push")
    assert.equal(p.headers.authorization, `Bearer ${SECRET}`)
    assert.equal(p.headers["x-account-sub"], SUB)
    assert.equal(p.body.workId, "w-pdf")
    assert.equal(p.body.rating, 4)
    assert.ok(p.body.ratedAt >= before, "stamped by the server")
    assert.equal(p.body.finishedAt, null)
    const stamped = await waitFor(async () => (await library()).notebooks[pdfEntry].ratedAt?.getTime() === p.body.ratedAt, "the stamp in the doc")
    assert.ok(stamped)
    await waitFor(() => readLibrary(handle.doc()).notebooks[pdfEntry].ratedAt?.getTime() === p.body.ratedAt, "the stamp on the tablet")
    assert.equal(pushed.length, 1, "one push for one change")

    // Finishing it on the tablet goes too, with the same rating.
    handle.change(d => { d.notebooks[pdfEntry].finishedAt = new Date(1_900_000_000_000) })
    const f = await waitFor(() => (pushed.length === 2 ? pushed[1] : null), "the finish")
    assert.deepEqual(f.body, { workId: "w-pdf", rating: 4, ratedAt: p.body.ratedAt, finishedAt: 1_900_000_000_000 })
    await shutdown(repo)
  })

  test("entries not from Links get ratedAt stamped too, and are not pushed", async () => {
    const handle = await libraryHandle()
    const id = "own-book"
    const now = new Date()
    // A plain entry, written as a client would.
    handle.change(d => { d.notebooks[id] = notebookEntryValue({ id, docUrl: "automerge:abc", title: "Own", folderId: null, kind: "notebook", source: { kind: "none" }, createdAt: now, updatedAt: now }) })
    const count = pushed.length
    handle.change(d => { d.notebooks[id].rating = 6 })
    await waitFor(async () => (await library()).notebooks[id].ratedAt, "the stamp")
    await h.server.links!.pushNow()
    assert.equal(pushed.length, count)
  })

  test("failed pushes wait in the queue, survive a restart, and are retried", async () => {
    workerStatus = 503
    const handle = await libraryHandle()
    const count = pushed.length
    handle.change(d => { d.notebooks[pdfEntry].rating = 2; d.notebooks[pdfEntry].ratedAt = new Date(2_000_000_000_000) })
    await waitFor(() => pushed.length > count, "the first try")
    const row = () => h.server.accounts.db.prepare("SELECT attempts, next_at, body FROM links_push").get() as { attempts: number; next_at: number; body: string } | undefined
    await waitFor(() => row()?.attempts === 1, "the retry recorded")
    assert.ok(row()!.next_at > Date.now() + 20_000, "backed off")
    assert.equal(JSON.parse(row()!.body).rating, 2)

    // A restart keeps it; once due and the worker is back, it goes.
    workerStatus = 200
    await h.server.close()
    const server = await startServer({ ...baseConfig(h), linksBridge: { secret: SECRET, workerUrl: workerBase } })
    try {
      server.accounts.db.prepare("UPDATE links_push SET next_at = 0").run()
      await server.links!.pushNow()
      assert.equal((server.accounts.db.prepare("SELECT count(*) AS n FROM links_push").get() as { n: number }).n, 0)
      assert.deepEqual(pushed.at(-1)!.body, { workId: "w-pdf", rating: 2, ratedAt: 2_000_000_000_000, finishedAt: 1_900_000_000_000 })
    } finally {
      // The harness closes this one on teardown.
      h.server = server
    }
  })

  test("refused for good (4xx): dropped, not retried", async () => {
    workerStatus = 404
    const handle = await libraryHandle()
    handle.change(d => { d.notebooks[pdfEntry].rating = 5; d.notebooks[pdfEntry].ratedAt = new Date(2_100_000_000_000) })
    await waitFor(() => pushed.at(-1)?.body.rating === 5, "the try")
    await waitFor(() => (h.server.accounts.db.prepare("SELECT count(*) AS n FROM links_push").get() as { n: number }).n === 0, "dropped")
    workerStatus = 200
  })
})

describe("the Links bridge, off and strict", () => {
  test("without the secret the routes don't exist", async () => {
    const h = await startHarness()
    try {
      const res = await fetch(`${h.base}/api/links-bridge/account`, { headers: { authorization: `Bearer ${SECRET}`, "x-account-sub": SUB } })
      assert.equal(res.status, 404)
      assert.equal(h.server.links, null)
    } finally {
      await h.close()
    }
  })

  test("without allowPrivate it won't fetch from this machine", async () => {
    const h = await startHarness({ linksBridge: { secret: SECRET, workerUrl: null }, linksFetch: { maxBytes: 1024 * 1024, allowPrivate: false } })
    try {
      await userWithToken(h, "eve")
      h.server.accounts.db.prepare("UPDATE users SET ht_user_id = ? WHERE username = 'eve'").run(SUB)
      for (const url of ["http://127.0.0.1/x", "http://localhost/x", "http://[::1]/x", "http://169.254.169.254/latest/meta-data/", "http://10.0.0.1/"]) {
        const res = await api(h, "/api/links-bridge/documents", { workId: url, url, title: "x" })
        assert.deepEqual([res.status, await res.json()], [422, { error: "unfetchable" }], url)
      }
    } finally {
      await h.close()
    }
  })
})

function baseConfig(h: Harness) {
  return {
    stateDir: h.stateDir, host: "127.0.0.1", port: 0, openSignup: false, publicOrigin: null, trustProxy: false,
    maxBlobBytes: 8 * 1024 * 1024, staticDir: null, sessionIdleDays: 180, htUrl: null, htLinks: new Map(), accounts: null,
    connectClients: new Map(), linksBridge: null, linksFetch: { maxBytes: 8 * 1024 * 1024, allowPrivate: true }, devLogin: false,
    argon2: { memory: 1024, passes: 1, parallelism: 1 },
    docIdleMs: 10 * 60_000,
    metricsPort: null,
  }
}
