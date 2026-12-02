/*
 * Readings: the bridge between this server and the Links worker ($HOTLUSTRE_APPDATA/readings/
 * design.md in Flow; media-inbox's notable-bridge routes are the other end).
 *
 * Every call, both ways, carries `Authorization: Bearer <shared secret>` and `x-account-sub`: the
 * humane.tools account, which is `users.ht_user_id` here (recorded at the first sign-in through
 * humane tools). Only accounts signed in to both apps with humane tools are bridged.
 *
 * In: Links sends a link (documents: fetched, made a PDF or EPUB entry in the folder "Links") and
 * readings (rating, ratedAt, finishedAt) of works it sent; a rating counts only when its ratedAt is
 * newer than the entry's.
 * Out: when an entry sent from Links changes its rating or finishedAt here (the Boox, the PWA),
 * the reading goes to the worker, through a persisted queue retried with backoff. links_entries
 * keeps the reading each entry last had, so each change is pushed once and what came from Links
 * is never pushed back.
 * ratedAt: writers that set a rating stamp it (setRating); for the ones that don't yet (the Boox
 * app), the server stamps it when it sees a rating change without it.
 */
import type { IncomingMessage, ServerResponse } from "node:http"
import { randomUUID, timingSafeEqual } from "node:crypto"
import { stringifyAutomergeUrl, type DocHandle, type DocHandleChangePayload, type DocumentId, type Repo } from "@automerge/automerge-repo"
import { DEFAULT_CANVAS_WIDTH, folderValue, notebookEntryValue, notebookValue, type Background, type BookMeta, type Page, type Source } from "@notable/schema"
import type { Config } from "./config.ts"
import type { Accounts, User } from "./accounts.ts"
import type { BlobStore } from "./blobs.ts"
import { HttpError, json, readJson } from "./http.ts"
import { FailureLimiter } from "./rateLimit.ts"
import { FetchFailure, safeFetch, type Fetched } from "./safeFetch.ts"
import { articleEpub, articleMeta, readArticle, EPUB_LAYOUT } from "./article.ts"
import { countPages, decodableImage } from "./documents.ts"

type D = Record<string, any>
type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>
type Linked = User & { htUserId: string }

/** What both sides keep of a reading. ratedAt is 0 for an entry never rated; finishedAt null when not finished. */
export type Reading = { rating: number | null; ratedAt: number; finishedAt: number | null }

export type LinksBridge = {
  routes: Record<string, Handler>
  /** Sends the readings that are due now; resolves when this round is done. */
  pushNow: () => Promise<void>
  /** A library the bridge watches: it must stay loaded, or its change listener goes with it. */
  watches: (documentId: DocumentId) => boolean
  close: () => Promise<void>
}

export type BridgeDeps = {
  config: Config
  accounts: Accounts
  repo: Repo
  blobs: BlobStore
  ensureLibrary: (user: User) => Promise<string>
  log: (msg: string) => void
}

export const LINKS_FOLDER = "Links"
/** Documents fetched per account and hour. */
const SENDS_PER_HOUR = 30
/** Fetches (and conversions) at once, across accounts. */
const PARALLEL_FETCHES = 2
const PAGE_TIMEOUT_MS = 30_000
/** For a whole send: the page, its images and the conversion. */
const SEND_TIMEOUT_MS = 90_000
const IMAGE_TIMEOUT_MS = 10_000
const IMAGE_MAX_BYTES = 5 * 1024 * 1024
const IMAGES_MAX_BYTES = 20 * 1024 * 1024
const MAX_IMAGES = 40
const PUSH_TIMEOUT_MS = 15_000
const PUSH_BATCH = 20
const PUSH_RETRY_MIN_MS = 30_000
const PUSH_RETRY_MAX_MS = 6 * 3600_000
/** A reading that can't be delivered in about two weeks of retries is dropped (logged). */
const PUSH_MAX_ATTEMPTS = 60

const sameSecret = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
const sameReading = (a: Reading, b: Reading) => a.rating === b.rating && a.ratedAt === b.ratedAt && a.finishedAt === b.finishedAt

/** An entry's reading, from the doc. */
export function readingOf(e: D): Reading {
  return {
    rating: typeof e.rating === "number" ? e.rating : null,
    ratedAt: e.ratedAt instanceof Date ? e.ratedAt.getTime() : 0,
    finishedAt: e.finishedAt instanceof Date ? e.finishedAt.getTime() : null,
  }
}

const isRating = (v: unknown): v is number | null => v === null || (Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 10)
const isTime = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 8.64e15
const text = (v: unknown, name: string, max: number, required = true): string => {
  if (typeof v !== "string" || (required && !v.trim()) || v.length > max) throw new HttpError(400, `${name} must be a string of 1 to ${max} characters`)
  return v.trim()
}

/** A serial queue per key: one send per account at a time. */
class Locks {
  #tails = new Map<number, Promise<unknown>>()
  run<T>(key: number, fn: () => Promise<T>): Promise<T> {
    const prev = this.#tails.get(key) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(fn)
    this.#tails.set(key, next)
    void next.finally(() => { if (this.#tails.get(key) === next) this.#tails.delete(key) }).catch(() => {})
    return next
  }
}

class Semaphore {
  #free: number
  #waiting: (() => void)[] = []
  constructor(n: number) { this.#free = n }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#free > 0) this.#free--
    else await new Promise<void>(r => this.#waiting.push(r))
    try {
      return await fn()
    } finally {
      const next = this.#waiting.shift()
      if (next) next()
      else this.#free++
    }
  }
}

const IMAGE_TYPES: [string, (b: Uint8Array) => boolean][] = [
  ["image/jpeg", b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ["image/png", b => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47],
  ["image/gif", b => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38],
  ["image/webp", b => Buffer.from(b.subarray(0, 4)).toString("latin1") === "RIFF" && Buffer.from(b.subarray(8, 12)).toString("latin1") === "WEBP"],
]

type Made = { kind: "pdf" | "epub"; bytes: Uint8Array; pages: number; title: string | null; meta?: BookMeta }

export function openLinksBridge(d: BridgeDeps): LinksBridge | null {
  const { config, accounts, repo, blobs, log } = d
  const bridge = config.linksBridge
  if (!bridge) {
    log("Links bridge off: NOTABLE_LINKS_BRIDGE_SECRET is not set")
    return null
  }
  if (!bridge.workerUrl) log("Links bridge: NOTABLE_LINKS_WORKER_URL is not set, so readings changed here are not sent to Links")
  const db = accounts.db
  const sendLimit = new FailureLimiter(SENDS_PER_HOUR, 3600_000)
  const locks = new Locks()
  const fetches = new Semaphore(PARALLEL_FETCHES)
  const watched = new Map<number, Promise<DocHandle<D>>>()
  const watchedDocs = new Set<string>()
  const unsubscribe: (() => void)[] = []
  let closed = false

  // --- links_entries and links_push ------------------------------------------------------------

  const entryRow = (userId: number, workId: string) =>
    db.prepare("SELECT entry_id, reading FROM links_entries WHERE user_id = ? AND work_id = ?").get(userId, workId) as { entry_id: string; reading: string } | undefined
  const saveEntry = (userId: number, workId: string, entryId: string, r: Reading) =>
    db.prepare("INSERT INTO links_entries (user_id, work_id, entry_id, reading, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (user_id, work_id) DO UPDATE SET entry_id = excluded.entry_id, reading = excluded.reading")
      .run(userId, workId, entryId, JSON.stringify(r), Date.now())
  const saveReading = (userId: number, workId: string, r: Reading) =>
    db.prepare("UPDATE links_entries SET reading = ? WHERE user_id = ? AND work_id = ?").run(JSON.stringify(r), userId, workId)
  /** A newer reading of the same work replaces one still waiting. */
  const enqueue = (userId: number, workId: string, r: Reading) => {
    db.prepare("INSERT INTO links_push (user_id, work_id, body, attempts, next_at) VALUES (?, ?, ?, 0, ?) ON CONFLICT (user_id, work_id) DO UPDATE SET body = excluded.body, attempts = 0, next_at = excluded.next_at")
      .run(userId, workId, JSON.stringify({ workId, ...r }), Date.now())
    schedule(0)
  }

  // --- the library: watching it, and the server's own edits -----------------------------------

  const library = (user: Linked): Promise<DocHandle<D>> => {
    let p = watched.get(user.id)
    if (!p) {
      p = (async () => {
        const docId = await d.ensureLibrary(user)
        watchedDocs.add(docId)
        const handle = await repo.find<D>(stringifyAutomergeUrl(docId as DocumentId))
        const listener = (c: DocHandleChangePayload<D>) => onChange(user, handle, c)
        handle.on("change", listener)
        unsubscribe.push(() => handle.off("change", listener))
        catchUp(user, handle.doc())
        return handle
      })()
      p.catch(e => { watched.delete(user.id); log(`Links bridge: can't open ${user.username}'s library: ${(e as Error).message}`) })
      watched.set(user.id, p)
    }
    return p
  }

  /** An entry sent from Links whose reading moved since it was last seen: push it. */
  const consider = (user: Linked, entryId: string, e: D) => {
    const workId = String(e.linksWorkId)
    const row = entryRow(user.id, workId)
    if (!row || row.entry_id !== entryId) return
    const now = readingOf(e)
    if (sameReading(now, JSON.parse(row.reading))) return
    saveReading(user.id, workId, now)
    if (bridge.workerUrl) enqueue(user.id, workId, now)
  }

  /** Changes made while the server wasn't watching (it was down, or the account just linked). */
  const catchUp = (user: Linked, doc: D) => {
    const rows = db.prepare("SELECT entry_id FROM links_entries WHERE user_id = ?").all(user.id) as { entry_id: string }[]
    for (const { entry_id } of rows) {
      const e = doc.notebooks?.[entry_id]
      if (e?.linksWorkId !== undefined) consider(user, entry_id, e)
    }
  }

  /** Only the entries the patches touch are looked at, never the whole library. */
  const onChange = (user: Linked, handle: DocHandle<D>, { doc, patches, patchInfo }: DocHandleChangePayload<D>) => {
    const touched = new Map<string, Set<string>>()
    for (const p of patches) {
      if (p.path[0] !== "notebooks" || p.path.length < 2) continue
      const id = String(p.path[1])
      const keys = touched.get(id) ?? new Set<string>()
      keys.add(p.path.length === 2 ? "*" : String(p.path[2]))
      touched.set(id, keys)
    }
    const stamp: string[] = []
    for (const [id, keys] of touched) {
      const e = doc.notebooks?.[id]
      if (!e) continue
      const before = patchInfo.before?.notebooks?.[id]
      if (keys.has("rating") && !keys.has("ratedAt") && !keys.has("*") && before && before.rating !== e.rating) {
        stamp.push(id)
        continue // pushed once stamped
      }
      if (e.linksWorkId !== undefined) consider(user, id, e)
    }
    if (stamp.length) setImmediate(() => {
      if (closed) return
      const at = new Date()
      handle.change(x => { for (const id of stamp) if (x.notebooks[id]) x.notebooks[id].ratedAt = at })
    })
  }

  // --- making a document -----------------------------------------------------------------------

  const fetchImage = (signal: AbortSignal) => {
    let total = 0
    return async (url: string) => {
      if (total >= IMAGES_MAX_BYTES) return null
      const f = await safeFetch(url, {
        maxBytes: Math.min(IMAGE_MAX_BYTES, IMAGES_MAX_BYTES - total), timeoutMs: IMAGE_TIMEOUT_MS, signal,
        allowPrivate: config.linksFetch.allowPrivate, accept: "image/jpeg,image/png,image/gif;q=0.9,image/webp;q=0.5,*/*;q=0.1",
      }).catch(() => null)
      if (!f) return null
      const bytes = new Uint8Array(f.body)
      const mediaType = IMAGE_TYPES.find(([, magic]) => magic(bytes))?.[0]
      if (!mediaType || !(await decodableImage(bytes))) return null
      total += bytes.length
      return { bytes, mediaType }
    }
  }

  const decodeHtml = (f: Fetched): string => {
    const head = f.body.subarray(0, 4096).toString("latin1")
    const label = /charset=["']?([\w-]+)/i.exec(f.contentType)?.[1] ?? /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1] ?? "utf-8"
    try {
      return new TextDecoder(label).decode(f.body)
    } catch {
      return new TextDecoder("utf-8").decode(f.body)
    }
  }

  const kindOf = (f: Fetched): "pdf" | "epub" | "html" | null => {
    const type = f.contentType.split(";")[0].trim()
    const head = f.body.subarray(0, 1024).toString("latin1")
    if (type === "application/pdf" || head.startsWith("%PDF-")) return "pdf"
    if (type === "application/epub+zip") return "epub"
    if (type === "text/html" || type === "application/xhtml+xml") return "html"
    if ((!type || type === "text/plain" || type === "application/octet-stream") && /<(!doctype html|html|head|body)[\s>]/i.test(head)) return "html"
    return null
  }

  /** The URL as a PDF or EPUB, or the reason (422) it can't be one. */
  const makeDocument = async (url: string, title: string): Promise<Made> => {
    const signal = AbortSignal.timeout(SEND_TIMEOUT_MS)
    let page: Fetched
    try {
      page = await safeFetch(url, {
        maxBytes: Math.min(config.linksFetch.maxBytes, config.maxBlobBytes), timeoutMs: PAGE_TIMEOUT_MS, signal,
        allowPrivate: config.linksFetch.allowPrivate, accept: "text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.5",
      })
    } catch (e) {
      if (e instanceof FetchFailure) {
        log(`Links bridge: fetching ${hostOf(url)} failed (${e.code}): ${e.message}`)
        throw new HttpError(422, "unfetchable")
      }
      throw e
    }
    const kind = kindOf(page)
    if (kind === "pdf" || kind === "epub") {
      const bytes = new Uint8Array(page.body)
      const opened = await countPages(bytes, kind).catch(() => null)
      if (!opened) throw new HttpError(422, "unsupported")
      return { kind, bytes, pages: opened.pages, title: opened.title }
    }
    if (kind !== "html") throw new HttpError(422, "unsupported")
    const article = await readArticle(decodeHtml(page), page.url, fetchImage(signal), { maxImages: MAX_IMAGES })
    if (!article) throw new HttpError(422, "unsupported")
    const bytes = articleEpub(article, title || article.title, url)
    if (bytes.length > config.maxBlobBytes) throw new HttpError(422, "unsupported")
    const opened = await countPages(bytes, "epub").catch(() => null)
    if (!opened) throw new HttpError(422, "unsupported")
    return { kind: "epub", bytes, pages: opened.pages, title: article.title, meta: articleMeta(article, page.url) }
  }

  /** The folder "Links" at the root (not in the trash), made when missing. Inside a change. */
  const linksFolder = (x: D, now: Date): string => {
    for (const [id, f] of Object.entries<D>(x.folders)) {
      if (String(f.title) === LINKS_FOLDER && f.parentId == null && f.trashedAt == null) return id
    }
    const id = randomUUID()
    x.folders[id] = folderValue({ id, title: LINKS_FOLDER, parentId: null, createdAt: now, updatedAt: now })
    return id
  }

  /** Stores the document and adds its notebook doc and library entry. */
  const addEntry = async (user: Linked, lib: DocHandle<D>, made: Made, o: { workId: string; url: string; title: string; rating?: number | null; ratedAt?: number }) => {
    const hash = await blobs.writeBytes(made.bytes, h => accounts.addBlobOwner(h, user.id))
    const now = new Date()
    const entryId = randomUUID()
    const background = (type: string): Background => ({ type, native: null, blob: hash })
    // As the PWA adds a document (web/app/src/lib/upload.ts): one page per document page, pinned with "pdfN".
    const pages: Page[] = Array.from({ length: made.pages }, (_, i) => ({
      id: randomUUID(), background: background(`pdf${i}`), strokes: {}, images: {}, createdAt: now, updatedAt: now,
    }))
    const nb = repo.create(notebookValue({
      notebookId: entryId,
      canvasWidth: DEFAULT_CANVAS_WIDTH,
      openPageId: pages[0].id,
      defaultBackground: background("autoPdf"),
      pageOrder: pages.map(p => p.id),
      pages: Object.fromEntries(pages.map(p => [p.id, p])),
    }))
    if (!accounts.claimDoc(nb.documentId, user.id)) throw new Error("could not claim a fresh notebook doc")
    await repo.flush([nb.documentId])
    const source: Source = made.kind === "pdf" ? { kind: "pdf", blob: hash } : { kind: "epub", blob: hash, layout: EPUB_LAYOUT }
    // Links sends `rating: null, ratedAt: 0` for a work never rated: then the entry has neither.
    const neverRated = o.rating === undefined || (o.rating === null && !o.ratedAt)
    const rated = neverRated ? {} : { rating: o.rating!, ratedAt: new Date(o.ratedAt || now.getTime()) }
    const entry = {
      id: entryId, docUrl: nb.url, title: o.title || made.title || hostOf(o.url), kind: "notebook" as const, source,
      createdAt: now, updatedAt: now, pageCount: made.pages, sourceUrl: o.url, linksWorkId: o.workId,
      ...(made.meta ? { meta: made.meta } : {}), ...rated,
    }
    // Recorded first, so the change below is no news to the watcher.
    saveEntry(user.id, o.workId, entryId, readingOf(rated))
    lib.change(x => { x.notebooks[entryId] = notebookEntryValue({ ...entry, folderId: linksFolder(x, now) }) })
    await repo.flush([lib.documentId])
    return entryId
  }

  // --- the routes ------------------------------------------------------------------------------

  /** The account a bridge call is for; 401/400/404 as the design names them. */
  const bridgeUser = (req: IncomingMessage): Linked => {
    const header = req.headers.authorization
    if (!header?.startsWith("Bearer ") || !sameSecret(header.slice(7).trim(), bridge.secret)) throw new HttpError(401, "invalid_token")
    const sub = req.headers["x-account-sub"]
    if (typeof sub !== "string" || !sub.trim()) throw new HttpError(400, "missing_sub")
    const user = accounts.userByHtUserId(sub.trim())
    if (!user) throw new HttpError(404, "unknown_account")
    return user
  }

  const routes: Record<string, Handler> = {
    "GET /api/links-bridge/account": async (req, res) => {
      const user = bridgeUser(req)
      void library(user).catch(() => {})
      json(res, 200, { username: user.username })
    },

    "POST /api/links-bridge/documents": async (req, res) => {
      const user = bridgeUser(req)
      const body = await readJson(req)
      const workId = text(body.workId, "workId", 200)
      const url = text(body.url, "url", 4096)
      const title = typeof body.title === "string" ? body.title.trim().slice(0, 1000) : ""
      if (body.rating !== undefined && !isRating(body.rating)) throw new HttpError(400, "rating must be 1 to 10 or null")
      if (body.ratedAt !== undefined && !isTime(body.ratedAt)) throw new HttpError(400, "ratedAt must be a time in ms")
      const rating = body.rating as number | null | undefined
      const ratedAt = body.ratedAt as number | undefined
      const result = await locks.run(user.id, async () => {
        const lib = await library(user)
        const row = entryRow(user.id, workId)
        // Idempotent per work, as long as the entry exists (in the trash too); deleted for good, it is made again.
        if (row && lib.doc().notebooks?.[row.entry_id]) return { status: 200, entryId: row.entry_id, created: false }
        const wait = sendLimit.retryAfter(String(user.id))
        if (wait > 0) throw new HttpError(429, "too many documents, try again later", { "retry-after": String(wait) })
        sendLimit.fail(String(user.id))
        const made = await fetches.run(() => makeDocument(url, title))
        const entryId = await addEntry(user, lib, made, { workId, url, title, rating, ratedAt })
        log(`Links bridge: ${user.username} got ${made.kind} from ${hostOf(url)} (${made.pages} pages)`)
        return { status: 201, entryId, created: true }
      })
      json(res, result.status, { entryId: result.entryId, created: result.created })
    },

    "POST /api/links-bridge/readings": async (req, res) => {
      const user = bridgeUser(req)
      const body = await readJson(req)
      const workId = text(body.workId, "workId", 200)
      if (!isRating(body.rating)) throw new HttpError(400, "rating must be 1 to 10 or null")
      if (!isTime(body.ratedAt)) throw new HttpError(400, "ratedAt must be a time in ms")
      const hasFinished = body.finishedAt !== undefined
      if (hasFinished && body.finishedAt !== null && !isTime(body.finishedAt)) throw new HttpError(400, "finishedAt must be a time in ms or null")
      const applied = await locks.run(user.id, async () => {
        const lib = await library(user)
        const row = entryRow(user.id, workId)
        const e = row && lib.doc().notebooks?.[row.entry_id]
        if (!row || !e) throw new HttpError(404, "no_entry")
        const cur = readingOf(e)
        const next: Reading = { ...cur }
        // Newest wins for the rating; finishedAt has no stamp of its own and is taken as sent.
        if (body.ratedAt as number > cur.ratedAt) Object.assign(next, { rating: body.rating, ratedAt: body.ratedAt })
        if (hasFinished) next.finishedAt = body.finishedAt as number | null
        if (sameReading(next, cur)) return false
        // Recorded first: what came from Links is not pushed back.
        saveReading(user.id, workId, next)
        lib.change(x => {
          const t = x.notebooks[row.entry_id]
          if (next.rating !== cur.rating || next.ratedAt !== cur.ratedAt) {
            t.rating = next.rating
            t.ratedAt = new Date(next.ratedAt)
          }
          if (next.finishedAt !== cur.finishedAt) t.finishedAt = next.finishedAt === null ? null : new Date(next.finishedAt)
        })
        return true
      })
      json(res, 200, { applied })
    },
  }

  // --- pushing to Links ------------------------------------------------------------------------

  let timer: NodeJS.Timeout | undefined
  let running: Promise<void> | null = null
  let again = false

  const schedule = (ms: number) => {
    if (closed || !bridge.workerUrl) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => void pushNow(), ms)
    timer.unref()
  }

  type PushRow = { user_id: number; work_id: string; body: string; attempts: number }
  const pushOne = async (row: PushRow) => {
    const ht = db.prepare("SELECT ht_user_id FROM users WHERE id = ?").get(row.user_id) as { ht_user_id: string | null } | undefined
    const forget = () => db.prepare("DELETE FROM links_push WHERE user_id = ? AND work_id = ? AND body = ?").run(row.user_id, row.work_id, row.body)
    if (!ht?.ht_user_id) return void forget()
    let status = 0
    try {
      const res = await fetch(`${bridge.workerUrl}/api/notable-bridge/readings`, {
        method: "POST",
        headers: { authorization: `Bearer ${bridge.secret}`, "x-account-sub": ht.ht_user_id, "content-type": "application/json" },
        body: row.body,
        signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      })
      status = res.status
      await res.body?.cancel()
    } catch (e) {
      log(`Links bridge: pushing a reading failed: ${(e as Error).message}`)
    }
    if (status >= 200 && status < 300) return void forget()
    // Refused for good (unknown account, bad request): retrying won't help.
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
      log(`Links bridge: the worker refused a reading of ${row.work_id} (${status}); dropped`)
      return void forget()
    }
    const attempts = row.attempts + 1
    if (attempts >= PUSH_MAX_ATTEMPTS) {
      log(`Links bridge: a reading of ${row.work_id} could not be delivered in ${attempts} tries; dropped`)
      return void forget()
    }
    const delay = Math.min(PUSH_RETRY_MIN_MS * 2 ** (attempts - 1), PUSH_RETRY_MAX_MS)
    db.prepare("UPDATE links_push SET attempts = ?, next_at = ? WHERE user_id = ? AND work_id = ? AND body = ?").run(attempts, Date.now() + delay, row.user_id, row.work_id, row.body)
  }

  const pushNow = async (): Promise<void> => {
    if (!bridge.workerUrl) return
    if (running) { again = true; return running }
    running = (async () => {
      do {
        again = false
        for (;;) {
          const rows = db.prepare("SELECT user_id, work_id, body, attempts FROM links_push WHERE next_at <= ? ORDER BY next_at LIMIT ?").all(Date.now(), PUSH_BATCH) as PushRow[]
          if (!rows.length || closed) break
          for (const row of rows) await pushOne(row)
        }
      } while (again && !closed)
    })().finally(() => {
      running = null
      const next = db.prepare("SELECT min(next_at) AS at FROM links_push").get() as { at: number | null }
      if (next.at !== null) schedule(Math.max(0, next.at - Date.now()))
    })
    return running
  }

  // Accounts that can be bridged are watched from the start, so a rating on the Boox reaches
  // Links without a call from Links first.
  for (const user of accounts.htLinkedUsers()) void library(user).catch(() => {})
  schedule(0)

  return {
    routes,
    pushNow,
    watches: documentId => watchedDocs.has(documentId),
    close: async () => {
      closed = true
      if (timer) clearTimeout(timer)
      for (const off of unsubscribe) off()
      await running
    },
  }
}

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname
  } catch {
    return "?"
  }
}
