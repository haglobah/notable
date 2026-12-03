/// <reference lib="webworker" />
/*
 * MuPDF off the main thread: page sizes and page bitmaps for the reader, and the whole
 * Download-as-PDF projection. Each app has a worker entry of its own that calls servePdfWorker
 * with where its blobs are (the PWA: /api/blobs, through its service worker's cache, so documents
 * read before stay readable and downloadable offline).
 */
import { docKeyId, entryFromWire, type DocKey, type WorkerRequest, type WorkerResponse } from "./pdfProtocol.ts"
import { outlineOf, searchDoc } from "./bookText.ts"
import { pageTextOf } from "./pageText.ts"

// mupdf.js initializes its WASM with top-level await. Importing it statically would keep this
// module from finishing evaluation, and messages that arrive before onmessage is set are dropped,
// so the reader's first requests were never answered. Load it on first use instead.
type Mupdf = typeof import("mupdf")
let mupdfModule: Promise<Mupdf> | undefined
const loadMupdf = () => (mupdfModule ??= import("mupdf"))

/** Where a blob's bytes are, by sha256; fetched with the page's cookies (same origin). */
export type BlobUrl = (hash: string) => string

let blobUrl: BlobUrl = hash => `/api/blobs/${hash}`

async function fetchBlob(hash: string): Promise<Uint8Array> {
  const res = await fetch(blobUrl(hash), { credentials: "same-origin" })
  if (res.status === 401) throw new Error("Your session has ended. Log in again.")
  if (res.status === 404) throw new Error(`The file ${hash.slice(0, 12)}… isn't on the server.`)
  if (!res.ok) throw new Error(`Loading ${hash.slice(0, 12)}… failed: HTTP ${res.status}`)
  return new Uint8Array(await res.arrayBuffer())
}

/** A few open documents; opening a big PDF again for every page would be slow. */
const open = new Map<string, Promise<InstanceType<Mupdf["Document"]>>>()
const MAX_OPEN = 3

function document(key: DocKey) {
  const id = docKeyId(key)
  let d = open.get(id)
  if (d) {
    open.delete(id)
    open.set(id, d)
    return d
  }
  d = Promise.all([fetchBlob(key.blob), loadMupdf()]).then(([bytes, mupdf]) => {
    const doc = mupdf.Document.openDocument(bytes, key.format === "pdf" ? "application/pdf" : "application/epub+zip")
    if (key.format === "epub") doc.layout(key.layout.w, key.layout.h, key.layout.em)
    return doc
  })
  d.catch(() => open.delete(id))
  open.set(id, d)
  while (open.size > MAX_OPEN) {
    const [oldId, old] = open.entries().next().value!
    open.delete(oldId)
    old.then(doc => doc.destroy(), () => {})
  }
  return d
}

async function sizes(key: DocKey): Promise<[number, number][]> {
  const doc = await document(key)
  return Array.from({ length: doc.countPages() }, (_, i) => {
    const page = doc.loadPage(i)
    const b = page.getBounds()
    page.destroy()
    return [b[2] - b[0], b[3] - b[1]] as [number, number]
  })
}

async function render(key: DocKey, index: number, width: number): Promise<ImageBitmap> {
  const [doc, mupdf] = await Promise.all([document(key), loadMupdf()])
  if (index < 0 || index >= doc.countPages()) throw new Error(`page ${index + 1} does not exist`)
  const page = doc.loadPage(index)
  try {
    const b = page.getBounds()
    const s = width / (b[2] - b[0])
    const pix = page.toPixmap(mupdf.Matrix.scale(s, s), mupdf.ColorSpace.DeviceRGB, false)
    try {
      const w = pix.getWidth(), h = pix.getHeight(), stride = pix.getStride(), rgb = pix.getPixels()
      const rgba = new Uint8ClampedArray(w * h * 4)
      for (let y = 0; y < h; y++) {
        for (let x = 0, i = y * stride, o = y * w * 4; x < w; x++, i += 3, o += 4) {
          rgba[o] = rgb[i]; rgba[o + 1] = rgb[i + 1]; rgba[o + 2] = rgb[i + 2]; rgba[o + 3] = 255
        }
      }
      return await createImageBitmap(new ImageData(rgba, w, h))
    } finally {
      pix.destroy()
    }
  } finally {
    page.destroy()
  }
}

/** Answers the reader's requests (client.ts) in this worker. */
export function servePdfWorker(scope: DedicatedWorkerGlobalScope, blobs: BlobUrl) {
  blobUrl = blobs
  const post = (m: WorkerResponse, transfer: Transferable[] = []) => scope.postMessage(m, transfer)
  scope.onmessage = ev => void answer(ev.data as WorkerRequest, post)
}

async function answer(req: WorkerRequest, post: (m: WorkerResponse, transfer?: Transferable[]) => void) {
  try {
    if (req.type === "sizes") post({ id: req.id, type: "sizes", sizes: await sizes(req.key) })
    else if (req.type === "render") {
      const bitmap = await render(req.key, req.index, req.width)
      post({ id: req.id, type: "render", bitmap }, [bitmap])
    } else if (req.type === "text") {
      const doc = await document(req.key)
      if (req.index < 0 || req.index >= doc.countPages()) throw new Error(`page ${req.index + 1} does not exist`)
      post({ id: req.id, type: "text", text: pageTextOf(doc, req.index) })
    } else if (req.type === "outline") {
      post({ id: req.id, type: "outline", outline: outlineOf(await document(req.key)) })
    } else if (req.type === "search") {
      const hits = searchDoc(await document(req.key), req.query, (done, total) => post({ id: req.id, type: "progress", done, total }))
      post({ id: req.id, type: "search", hits })
    } else if (req.type === "project") {
      // Automerge's WASM is only needed for downloads; reading pages shouldn't wait for it.
      const [A, { project }] = await Promise.all([import("@automerge/automerge"), import("./project.ts")])
      const pdf = await project(A.load(req.doc), entryFromWire(req.entry), fetchBlob,
        (done, total) => post({ id: req.id, type: "progress", done, total }))
      post({ id: req.id, type: "project", pdf }, [pdf.buffer])
    }
  } catch (e) {
    post({ id: req.id, type: "error", message: (e as Error).message || String(e) })
  }
}
