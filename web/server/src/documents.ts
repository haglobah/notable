/*
 * MuPDF on the server, loaded on first use (the WASM is large; a server without the Links bridge
 * never loads it). It checks a document the way every reader will open it and counts its pages,
 * which the notebook doc needs: one page per document page.
 */
import { EPUB_LAYOUT } from "./article.ts"

type Mupdf = typeof import("mupdf")
let mupdf: Promise<Mupdf> | undefined
const loadMupdf = () => (mupdf ??= import("mupdf"))

const MIME = { pdf: "application/pdf", epub: "application/epub+zip" } as const

/** Pages of the document as readers lay it out (an EPUB with EPUB_LAYOUT). Throws when MuPDF can't open it or it has none. */
export async function countPages(bytes: Uint8Array, kind: "pdf" | "epub"): Promise<{ pages: number; title: string | null }> {
  const m = await loadMupdf()
  const doc = m.Document.openDocument(bytes, MIME[kind])
  try {
    if (kind === "epub") doc.layout(EPUB_LAYOUT.w, EPUB_LAYOUT.h, EPUB_LAYOUT.em)
    const pages = doc.countPages()
    if (pages < 1) throw new Error("no pages")
    const title = doc.getMetaData("info:Title")?.trim() || null
    return { pages, title }
  } finally {
    doc.destroy()
  }
}

/** True when MuPDF can decode the image (an article image it can't show is left out). */
export async function decodableImage(bytes: Uint8Array): Promise<boolean> {
  const m = await loadMupdf()
  try {
    const img = new m.Image(bytes)
    const ok = img.getWidth() > 0 && img.getHeight() > 0
    img.destroy()
    return ok
  } catch {
    return false
  }
}
