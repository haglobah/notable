/*
 * Strict readers. Anything that does not match the schema throws SchemaError naming the dotted
 * path; nothing is repaired silently. The only normalization is pageOrder, whose inconsistent
 * states are legal results of concurrent edits.
 */
import { isImmutableString } from "@automerge/automerge"
import { isPageDeleted } from "./write.ts"
import {
  CODE_SCHEMA, CODE_VERSION, LIBRARY_SCHEMA, NOTEBOOK_SCHEMA, SCHEMA_VERSION,
  type Background, type BookMeta, type CodeDef, type CodeImage, type EntryKind, type Library, type Notebook, type NotebookEntry, type Page, type Source,
} from "./model.ts"

export class SchemaError extends Error {}

type Obj = Record<string, unknown>
const at = (p: string, k: string) => (p ? `${p}.${k}` : k)

function field(o: Obj, k: string, p: string): unknown {
  if (!(k in o) || o[k] === undefined) throw new SchemaError(`${at(p, k)}: missing`)
  return o[k]
}

function scalar(v: unknown, path: string): string {
  if (isImmutableString(v)) return v.toString()
  if (typeof v === "string") throw new SchemaError(`${path}: expected a scalar string, got collaborative Text`)
  throw new SchemaError(`${path}: expected a scalar string, got ${describe(v)}`)
}

const describe = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "list" : v instanceof Uint8Array ? "bytes" : typeof v)

const str = (o: Obj, k: string, p: string) => scalar(field(o, k, p), at(p, k))
const strOrNull = (o: Obj, k: string, p: string) => {
  const v = field(o, k, p)
  return v === null ? null : scalar(v, at(p, k))
}

function num(v: unknown, path: string): number {
  if (typeof v !== "number") throw new SchemaError(`${path}: expected a number, got ${describe(v)}`)
  return v
}

function int(v: unknown, path: string): number {
  if (!Number.isInteger(v)) throw new SchemaError(`${path}: expected an integer, got ${describe(v)} ${String(v)}`)
  return v as number
}

function map(o: Obj, k: string, p: string): Obj {
  const v = field(o, k, p)
  if (v === null || typeof v !== "object" || Array.isArray(v) || v instanceof Uint8Array || v instanceof Date || isImmutableString(v)) {
    throw new SchemaError(`${at(p, k)}: expected a map`)
  }
  return v as Obj
}

function list(o: Obj, k: string, p: string): unknown[] {
  const v = field(o, k, p)
  if (!Array.isArray(v)) throw new SchemaError(`${at(p, k)}: expected a list`)
  return v
}

function date(o: Obj, k: string, p: string): Date {
  const v = field(o, k, p)
  if (!(v instanceof Date)) throw new SchemaError(`${at(p, k)}: expected a timestamp`)
  return v
}

function bytes(o: Obj, k: string, p: string): Uint8Array {
  const v = field(o, k, p)
  if (!(v instanceof Uint8Array)) throw new SchemaError(`${at(p, k)}: expected bytes`)
  return Uint8Array.from(v)
}

function header(doc: Obj, expected: string, supported = SCHEMA_VERSION) {
  const schema = str(doc, "schema", "")
  if (schema !== expected) throw new SchemaError(`schema: expected '${expected}', got '${schema}'`)
  const version = int(field(doc, "version", ""), "version")
  if (version > supported) {
    throw new SchemaError(`version: doc is version ${version}, newer than supported ${supported}; update the app`)
  }
  if (version < 1) throw new SchemaError(`version: invalid ${version}`)
}

export function readLibrary(doc: unknown): Library {
  const d = doc as Obj
  header(d, LIBRARY_SCHEMA)
  const folders = map(d, "folders", "")
  const notebooks = map(d, "notebooks", "")
  // Optional (ADR-002): absent until the first definition is written.
  const codeDocUrl = "codeDocUrl" in d && d.codeDocUrl !== undefined ? scalar(d.codeDocUrl, "codeDocUrl") : undefined
  const quickNotebookId = "quickNotebookId" in d && d.quickNotebookId !== undefined ? scalar(d.quickNotebookId, "quickNotebookId") : undefined
  return {
    ...(codeDocUrl === undefined ? {} : { codeDocUrl }),
    ...(quickNotebookId === undefined ? {} : { quickNotebookId }),
    folders: Object.fromEntries(Object.keys(folders).map(id => {
      const p = `folders.${id}`
      const o = map(folders, id, "folders")
      return [id, {
        id, title: str(o, "title", p), parentId: strOrNull(o, "parentId", p), createdAt: date(o, "createdAt", p), updatedAt: date(o, "updatedAt", p),
        ...(has(o, "trashedAt") ? { trashedAt: dateOrNull(o, "trashedAt", p) } : {}),
      }]
    })),
    notebooks: Object.fromEntries(Object.keys(notebooks).map(id => {
      const p = `notebooks.${id}`
      const o = map(notebooks, id, "notebooks")
      const kind = str(o, "kind", p)
      if (kind !== "notebook" && kind !== "quickPage") throw new SchemaError(`${p}.kind: unknown kind '${kind}'`)
      return [id, {
        id,
        docUrl: str(o, "docUrl", p),
        title: str(o, "title", p),
        folderId: strOrNull(o, "folderId", p),
        kind: kind as EntryKind,
        source: readSource(map(o, "source", p), `${p}.source`),
        createdAt: date(o, "createdAt", p),
        updatedAt: date(o, "updatedAt", p),
        ...readBookFields(o, p),
      }]
    })),
  }
}

/** The optional keys of an entry (book fields, ratedAt, the Links origin); absent keys stay absent. */
type BookFields = Pick<NotebookEntry, "meta" | "readAt" | "finishedAt" | "pageCount" | "readPage" | "rating" | "queuedAt" | "trashedAt" | "ratedAt" | "sourceUrl" | "linksWorkId">

const has = (o: Obj, k: string) => k in o && o[k] !== undefined
const dateOrNull = (o: Obj, k: string, p: string) => (o[k] === null ? null : date(o, k, p))

function readBookFields(o: Obj, p: string): BookFields {
  const out: BookFields = {}
  if (has(o, "queuedAt")) out.queuedAt = dateOrNull(o, "queuedAt", p)
  if (has(o, "trashedAt")) out.trashedAt = dateOrNull(o, "trashedAt", p)
  if (has(o, "meta")) out.meta = readMeta(map(o, "meta", p), `${p}.meta`)
  if (has(o, "readAt")) out.readAt = date(o, "readAt", p)
  if (has(o, "finishedAt")) out.finishedAt = o.finishedAt === null ? null : date(o, "finishedAt", p)
  const count = (k: "pageCount" | "readPage") => {
    const v = int(o[k], `${p}.${k}`)
    if (v < 0) throw new SchemaError(`${p}.${k}: expected 0 or more, got ${v}`)
    return v
  }
  if (has(o, "pageCount")) out.pageCount = count("pageCount")
  if (has(o, "readPage")) out.readPage = count("readPage")
  if (has(o, "rating")) {
    if (o.rating === null) out.rating = null
    else {
      const r = int(o.rating, `${p}.rating`)
      if (r < 1 || r > 10) throw new SchemaError(`${p}.rating: expected 1 to 10, got ${r}`)
      out.rating = r
    }
  }
  if (has(o, "ratedAt")) out.ratedAt = date(o, "ratedAt", p)
  if (has(o, "sourceUrl")) out.sourceUrl = str(o, "sourceUrl", p)
  if (has(o, "linksWorkId")) out.linksWorkId = str(o, "linksWorkId", p)
  return out
}

function readMeta(o: Obj, p: string): BookMeta {
  const strs = (k: string) => list(o, k, p).map((v, i) => scalar(v, `${p}.${k}[${i}]`))
  const index = field(o, "seriesIndex", p)
  return {
    authors: strs("authors"),
    series: strOrNull(o, "series", p),
    seriesIndex: index === null ? null : num(index, `${p}.seriesIndex`),
    description: strOrNull(o, "description", p),
    publisher: strOrNull(o, "publisher", p),
    language: strOrNull(o, "language", p),
    isbn: strOrNull(o, "isbn", p),
    published: strOrNull(o, "published", p),
    subjects: strs("subjects"),
  }
}

/** The code doc (ADR-002). Entries are read whole; a malformed one fails the doc, naming it. */
export function readCode(doc: unknown): CodeImage {
  const d = doc as Obj
  header(d, CODE_SCHEMA, CODE_VERSION)
  const defs = map(d, "defs", "")
  return {
    defs: Object.fromEntries(Object.keys(defs).map((name): [string, CodeDef] => {
      const p = `defs.${name}`
      const o = map(defs, name, "defs")
      const hostApi = int(field(o, "hostApi", p), `${p}.hostApi`)
      if (hostApi < 1) throw new SchemaError(`${p}.hostApi: invalid ${hostApi}`)
      return [name, { name, source: str(o, "source", p), hostApi, updatedAt: date(o, "updatedAt", p), device: str(o, "device", p) }]
    })),
  }
}

function readSource(o: Obj, p: string): Source {
  const kind = str(o, "kind", p)
  if (kind === "none") return { kind }
  if (kind === "pdf") return { kind, blob: str(o, "blob", p) }
  if (kind === "epub") {
    const l = map(o, "layout", p)
    const lp = `${p}.layout`
    return { kind, blob: str(o, "blob", p), layout: { w: num(field(l, "w", lp), `${lp}.w`), h: num(field(l, "h", lp), `${lp}.h`), em: num(field(l, "em", lp), `${lp}.em`) } }
  }
  throw new SchemaError(`${p}.kind: unknown source kind '${kind}'`)
}

function readBackground(o: Obj, p: string): Background {
  return { type: str(o, "type", p), native: strOrNull(o, "native", p), blob: strOrNull(o, "blob", p) }
}

function readPage(o: Obj, id: string): Page {
  const p = `pages.${id}`
  const strokes = map(o, "strokes", p)
  const images = map(o, "images", p)
  return {
    id,
    background: readBackground(map(o, "background", p), `${p}.background`),
    strokes: Object.fromEntries(Object.keys(strokes).map(sid => {
      const sp = `${p}.strokes.${sid}`
      const s = map(strokes, sid, `${p}.strokes`)
      const bbox = list(s, "bbox", sp).map((v, i) => num(v, `${sp}.bbox[${i}]`))
      if (bbox.length !== 4) throw new SchemaError(`${sp}.bbox: expected 4 numbers, got ${bbox.length}`)
      return [sid, {
        id: sid,
        pen: str(s, "pen", sp),
        color: int(field(s, "color", sp), `${sp}.color`),
        size: num(field(s, "size", sp), `${sp}.size`),
        bbox: { left: bbox[0], top: bbox[1], right: bbox[2], bottom: bbox[3] },
        points: bytes(s, "points", sp),
        createdAt: date(s, "createdAt", sp),
        updatedAt: date(s, "updatedAt", sp),
      }]
    })),
    images: Object.fromEntries(Object.keys(images).map(iid => {
      const ip = `${p}.images.${iid}`
      const i = map(images, iid, `${p}.images`)
      const r = list(i, "rect", ip).map((v, k) => int(v, `${ip}.rect[${k}]`))
      if (r.length !== 4) throw new SchemaError(`${ip}.rect: expected 4 integers, got ${r.length}`)
      return [iid, {
        id: iid,
        blob: str(i, "blob", ip),
        rect: { x: r[0], y: r[1], width: r[2], height: r[3] },
        createdAt: date(i, "createdAt", ip),
        updatedAt: date(i, "updatedAt", ip),
      }]
    })),
    createdAt: date(o, "createdAt", p),
    updatedAt: date(o, "updatedAt", p),
  }
}

export function readNotebook(doc: unknown): Notebook {
  const d = doc as Obj
  header(d, NOTEBOOK_SCHEMA)
  const pagesObj = map(d, "pages", "")
  // A page marked deleted is left out with its content (see isPageDeleted).
  const pages = Object.fromEntries(Object.keys(pagesObj)
    .filter(id => !deletedPage(map(pagesObj, id, "pages"), `pages.${id}`))
    .map(id => [id, readPage(map(pagesObj, id, "pages"), id)]))
  const rawOrder = list(d, "pageOrder", "").map((v, i) => scalar(v, `pageOrder[${i}]`))
  const canvasWidth = "canvasWidth" in d && d.canvasWidth !== undefined ? num(d.canvasWidth, "canvasWidth") : undefined
  if (canvasWidth !== undefined && !(canvasWidth > 0)) throw new SchemaError(`canvasWidth: expected a positive number, got ${canvasWidth}`)
  return {
    notebookId: str(d, "notebookId", ""),
    ...(canvasWidth === undefined ? {} : { canvasWidth }),
    openPageId: strOrNull(d, "openPageId", ""),
    defaultBackground: readBackground(map(d, "defaultBackground", ""), "defaultBackground"),
    pageOrder: normalizeOrder(rawOrder, pages),
    pages,
  }
}

function deletedPage(o: Obj, p: string): boolean {
  if ("deleted" in o && o.deleted !== undefined && typeof o.deleted !== "boolean") {
    throw new SchemaError(`${p}.deleted: expected a boolean, got ${describe(o.deleted)}`)
  }
  return isPageDeleted(o)
}

/**
 * Concurrent "delete page" and "move page" merge into a pageOrder that may name deleted pages,
 * repeat a page, or miss one. Keep the first occurrence of each existing page and append the
 * missing ones, oldest first. Must match AutomergeSchema.normalizeOrder in Kotlin.
 */
function normalizeOrder(raw: string[], pages: Record<string, Page>): string[] {
  const ordered = new Set(raw.filter(id => id in pages))
  Object.values(pages)
    .filter(pg => !ordered.has(pg.id))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .forEach(pg => ordered.add(pg.id))
  return [...ordered]
}
