/*
 * The expected-content JSON stored next to each golden fixture: dates as ISO-8601, bytes as
 * base64, everything else as in the model. Kotlin reads the same files (FixtureJson.kt).
 */
import type { BookMeta, CodeImage, Library, Notebook, NotebookEntry, Page, Source } from "./model.ts"

type J = any

const d = (v: string) => new Date(v)
const dn = (v: string | null) => (v === null ? null : d(v))
const isoN = (v: Date | null) => (v === null ? null : v.toISOString())
const b64 = (v: string) => Uint8Array.from(Buffer.from(v, "base64"))

export function libraryFromJson(j: J): Library {
  return {
    ...(j.codeDocUrl === undefined ? {} : { codeDocUrl: j.codeDocUrl }),
    ...(j.quickNotebookId === undefined ? {} : { quickNotebookId: j.quickNotebookId }),
    folders: Object.fromEntries(Object.entries<J>(j.folders).map(([id, f]) =>
      [id, { id, title: f.title, parentId: f.parentId, createdAt: d(f.createdAt), updatedAt: d(f.updatedAt), ...(f.trashedAt === undefined ? {} : { trashedAt: dn(f.trashedAt) }) }])),
    notebooks: Object.fromEntries(Object.entries<J>(j.notebooks).map(([id, n]) =>
      [id, { id, docUrl: n.docUrl, title: n.title, folderId: n.folderId, kind: n.kind, source: n.source as Source, createdAt: d(n.createdAt), updatedAt: d(n.updatedAt), ...bookFieldsFromJson(n) }])),
  }
}

const bookFieldsFromJson = (n: J): Pick<NotebookEntry, "meta" | "readAt" | "finishedAt" | "pageCount" | "readPage" | "rating" | "queuedAt" | "trashedAt" | "ratedAt" | "sourceUrl" | "linksWorkId"> => ({
  ...(n.queuedAt === undefined ? {} : { queuedAt: dn(n.queuedAt) }),
  ...(n.trashedAt === undefined ? {} : { trashedAt: dn(n.trashedAt) }),
  ...(n.pageCount === undefined ? {} : { pageCount: n.pageCount }),
  ...(n.readPage === undefined ? {} : { readPage: n.readPage }),
  ...(n.rating === undefined ? {} : { rating: n.rating }),
  ...(n.meta === undefined ? {} : { meta: n.meta as BookMeta }),
  ...(n.readAt === undefined ? {} : { readAt: d(n.readAt) }),
  ...(n.finishedAt === undefined ? {} : { finishedAt: n.finishedAt === null ? null : d(n.finishedAt) }),
  ...(n.ratedAt === undefined ? {} : { ratedAt: d(n.ratedAt) }),
  ...(n.sourceUrl === undefined ? {} : { sourceUrl: n.sourceUrl }),
  ...(n.linksWorkId === undefined ? {} : { linksWorkId: n.linksWorkId }),
})

const bookFieldsToJson = (n: NotebookEntry): J => ({
  ...(n.queuedAt === undefined ? {} : { queuedAt: isoN(n.queuedAt) }),
  ...(n.trashedAt === undefined ? {} : { trashedAt: isoN(n.trashedAt) }),
  ...(n.pageCount === undefined ? {} : { pageCount: n.pageCount }),
  ...(n.readPage === undefined ? {} : { readPage: n.readPage }),
  ...(n.rating === undefined ? {} : { rating: n.rating }),
  ...(n.meta === undefined ? {} : { meta: n.meta }),
  ...(n.readAt === undefined ? {} : { readAt: n.readAt.toISOString() }),
  ...(n.finishedAt === undefined ? {} : { finishedAt: n.finishedAt === null ? null : n.finishedAt.toISOString() }),
  ...(n.ratedAt === undefined ? {} : { ratedAt: n.ratedAt.toISOString() }),
  ...(n.sourceUrl === undefined ? {} : { sourceUrl: n.sourceUrl }),
  ...(n.linksWorkId === undefined ? {} : { linksWorkId: n.linksWorkId }),
})

export function notebookFromJson(j: J): Notebook {
  return {
    notebookId: j.notebookId,
    ...(j.canvasWidth === undefined ? {} : { canvasWidth: j.canvasWidth }),
    openPageId: j.openPageId,
    defaultBackground: j.defaultBackground,
    pageOrder: j.pageOrder,
    pages: Object.fromEntries(Object.entries<J>(j.pages).map(([id, p]): [string, Page] => [id, {
      id,
      background: p.background,
      strokes: Object.fromEntries(Object.entries<J>(p.strokes).map(([sid, s]) => [sid, {
        id: sid, pen: s.pen, color: s.color, size: s.size,
        bbox: { left: s.bbox[0], top: s.bbox[1], right: s.bbox[2], bottom: s.bbox[3] },
        points: b64(s.points), createdAt: d(s.createdAt), updatedAt: d(s.updatedAt),
      }])),
      images: Object.fromEntries(Object.entries<J>(p.images).map(([iid, i]) => [iid, {
        id: iid, blob: i.blob, rect: { x: i.rect[0], y: i.rect[1], width: i.rect[2], height: i.rect[3] },
        createdAt: d(i.createdAt), updatedAt: d(i.updatedAt),
      }])),
      createdAt: d(p.createdAt),
      updatedAt: d(p.updatedAt),
    }])),
  }
}

export function libraryToJson(l: Library): J {
  return {
    ...(l.codeDocUrl === undefined ? {} : { codeDocUrl: l.codeDocUrl }),
    ...(l.quickNotebookId === undefined ? {} : { quickNotebookId: l.quickNotebookId }),
    folders: Object.fromEntries(Object.values(l.folders).map(f =>
      [f.id, { title: f.title, parentId: f.parentId, createdAt: f.createdAt.toISOString(), updatedAt: f.updatedAt.toISOString(), ...(f.trashedAt === undefined ? {} : { trashedAt: isoN(f.trashedAt) }) }])),
    notebooks: Object.fromEntries(Object.values(l.notebooks).map(n =>
      [n.id, { docUrl: n.docUrl, title: n.title, folderId: n.folderId, kind: n.kind, source: n.source, createdAt: n.createdAt.toISOString(), updatedAt: n.updatedAt.toISOString(), ...bookFieldsToJson(n) }])),
  }
}

export function notebookToJson(n: Notebook): J {
  return {
    notebookId: n.notebookId,
    ...(n.canvasWidth === undefined ? {} : { canvasWidth: n.canvasWidth }),
    openPageId: n.openPageId,
    defaultBackground: n.defaultBackground,
    pageOrder: n.pageOrder,
    pages: Object.fromEntries(Object.values(n.pages).map(p => [p.id, {
      background: p.background,
      strokes: Object.fromEntries(Object.values(p.strokes).map(s => [s.id, {
        pen: s.pen, color: s.color, size: s.size, bbox: [s.bbox.left, s.bbox.top, s.bbox.right, s.bbox.bottom],
        points: Buffer.from(s.points).toString("base64"), createdAt: s.createdAt.toISOString(), updatedAt: s.updatedAt.toISOString(),
      }])),
      images: Object.fromEntries(Object.values(p.images).map(i => [i.id, {
        blob: i.blob, rect: [i.rect.x, i.rect.y, i.rect.width, i.rect.height],
        createdAt: i.createdAt.toISOString(), updatedAt: i.updatedAt.toISOString(),
      }])),
      createdAt: p.createdAt.toISOString(),
      updatedAt: p.updatedAt.toISOString(),
    }])),
  }
}

export function codeFromJson(j: J): CodeImage {
  return {
    defs: Object.fromEntries(Object.entries<J>(j.defs).map(([name, x]) =>
      [name, { name, source: x.source, hostApi: x.hostApi, updatedAt: d(x.updatedAt), device: x.device }])),
  }
}

export function codeToJson(c: CodeImage): J {
  return {
    defs: Object.fromEntries(Object.values(c.defs).map(x =>
      [x.name, { source: x.source, hostApi: x.hostApi, updatedAt: x.updatedAt.toISOString(), device: x.device }])),
  }
}
