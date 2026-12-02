/*
 * Idle docs leave the server's memory (idleDocs.ts) and still sync afterwards; with the fix in
 * web/scripts/patch-deps.mjs they are really freed.
 */
import { test, describe, before, after } from "node:test"
import assert from "node:assert/strict"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { join } from "node:path"
import { Repo, type DocumentId } from "@automerge/automerge-repo"
import { NodeFSStorageAdapter } from "@automerge/automerge-repo-storage-nodefs"
import { IdleDocs } from "../src/idleDocs.ts"
import { metricsText } from "../src/metrics.ts"
import { startHarness, userWithToken, clientRepo, tryFind, waitFor, shutdown, type Harness } from "./helpers.ts"

setFlagsFromString("--expose-gc")
const gc = runInNewContext("gc") as () => void

type Note = { text: string; pages?: Record<string, { n: number }>; items?: number[] }
const pause = (ms: number) => new Promise(r => setTimeout(r, ms))

describe("idle docs", () => {
  let h: Harness
  let token: string

  before(async () => {
    h = await startHarness({ docIdleMs: 0 })
    token = await userWithToken(h, "alice")
  })
  after(async () => { await h.close() })

  test("an unloaded doc loads again for the next change and reaches a fresh device", async () => {
    const a = clientRepo(h, token)
    const doc = a.repo.create<Note>({ text: "one" })
    await waitFor(() => h.server.repo.handles[doc.documentId]?.isReady(), "the server has the doc")
    await pause(300)
    await waitFor(async () => (await h.server.unloadIdleDocs()) > 0 && !h.server.repo.handles[doc.documentId], "unloaded")

    doc.change(d => { d.text = "two" })
    await waitFor(() => h.server.repo.handles[doc.documentId]?.isReady() && h.server.repo.handles[doc.documentId].doc().text === "two", "the change reloads it")

    const b = clientRepo(h, token)
    const found = await tryFind<Note>(b.repo, doc.url)
    assert.notEqual(typeof found, "string")
    await waitFor(() => typeof found !== "string" && found.doc().text === "two", "the fresh device sees the change")
    await shutdown(a.repo, b.repo)
  })

  test("unloading keeps the doc on disk", async () => {
    // Unloading swaps the handle's doc for an empty one; without the fix the repo then saved that
    // over the stored doc (patch-deps.mjs).
    const a = clientRepo(h, token)
    const doc = a.repo.create<Note>({ text: "kept", items: [] })
    for (let i = 0; i < 12; i++) {
      doc.change(d => { d.items!.push(i) })
      await pause(120)
    }
    await waitFor(() => h.server.repo.handles[doc.documentId]?.doc()?.items?.length === 12, "the server has every change")
    await shutdown(a.repo)
    await pause(300)
    await waitFor(async () => (await h.server.unloadIdleDocs()) >= 0 && !h.server.repo.handles[doc.documentId], "unloaded")
    await pause(300)
    const disk = new Repo({ network: [], storage: new NodeFSStorageAdapter(join(h.stateDir, "docs")) })
    const stored = await disk.find<Note>(doc.url)
    assert.equal(stored.doc().items?.length, 12, "every change still on disk")
    await disk.shutdown()
  })

  test("an unloaded doc is freed", async () => {
    const { repo } = h.server
    const heap = async () => {
      for (let i = 0; i < 5; i++) { await new Promise(r => setTimeout(r, 10)); gc() }
      return process.memoryUsage().heapUsed
    }
    // A doc changed in the last 100 ms has a sync pending, which then waits two minutes for the
    // unloaded handle; a doc idle for minutes has none.
    const unload = async (id: DocumentId) => {
      await pause(300)
      await waitFor(async () => (await h.server.unloadIdleDocs()) >= 0 && !repo.handles[id], "unloaded")
    }
    const pages = Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`p${i}`, { n: i }]))
    const doc = repo.create<Note>({ text: "big", pages })
    await repo.flush([doc.documentId])
    await unload(doc.documentId)
    const before = await heap()
    // Loaded from storage: the way that kept every doc reachable before the fix.
    await repo.find<Note>(doc.url)
    const loaded = (await heap()) - before
    await unload(doc.documentId)
    const left = (await heap()) - before
    assert.ok(loaded > 5e6, `loading took ${loaded} bytes`)
    assert.ok(left < loaded / 4, `${left} of ${loaded} bytes still held after unloading (is web/scripts/patch-deps.mjs applied?)`)
  })
})

describe("IdleDocs", () => {
  test("keeps pinned docs and docs with a recent message", async () => {
    let now = 0
    const idle = new IdleDocs(1000, () => now)
    const repo = new Repo({ network: [] })
    const pinned = repo.create({ a: 1 })
    const used = repo.create({ b: 1 })
    const quiet = repo.create({ c: 1 })
    assert.equal(await idle.sweep(repo, () => false), 0, "first seen counts as used")
    now = 900
    idle.touch(used.documentId)
    now = 1500
    await pause(300)
    assert.equal(await idle.sweep(repo, id => id === pinned.documentId), 1)
    assert.deepEqual(Object.keys(repo.handles).sort(), [pinned.documentId, used.documentId].sort())
    assert.equal(idle.unloaded, 1)
    assert.equal(repo.handles[quiet.documentId as DocumentId], undefined)
    await repo.shutdown()
  })
})

test("metrics text", () => {
  const text = metricsText({ sockets: () => 2, docsLoaded: () => 7, docsUnloaded: () => 3 })
  assert.match(text, /^notable_docs_loaded 7$/m)
  assert.match(text, /^notable_docs_unloaded_total 3$/m)
  assert.match(text, /^notable_sync_sockets 2$/m)
  assert.match(text, /^# TYPE process_resident_memory_bytes gauge$/m)
  assert.match(text, /^process_resident_memory_bytes \d+$/m)
})
