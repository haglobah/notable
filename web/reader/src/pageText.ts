/*
 * A document page's text lines and links, for the selectable text and the clickable links over
 * its bitmap (textLayer.ts). Runs in the worker; positions are in document points.
 */
import type * as Mupdf from "mupdf"

type Doc = InstanceType<typeof Mupdf.Document>

export type TextLine = { x: number; y: number; w: number; h: number; size: number; family: string; text: string }
/** [uri] for a link out of the document, [page] (a document page) for one into it. */
export type PageLink = { x: number; y: number; w: number; h: number; uri?: string; page?: number }
export type PageText = { lines: TextLine[]; links: PageLink[] }

type JsonLine = { wmode: number; bbox: { x: number; y: number; w: number; h: number }; font: { family: string; size: number }; text: string }
type JsonBlock = { lines?: JsonLine[] }

const OPENABLE = /^(https?:|mailto:)/iu

export function pageTextOf(doc: Doc, index: number): PageText {
  const page = doc.loadPage(index)
  try {
    const st = page.toStructuredText("preserve-whitespace")
    let blocks: JsonBlock[]
    try {
      blocks = JSON.parse(st.asJSON()).blocks
    } finally {
      st.destroy()
    }
    const lines: TextLine[] = []
    for (const b of blocks)
      for (const l of b.lines ?? [])
        if (l.wmode === 0 && l.text.trim() && l.bbox.w > 0 && l.bbox.h > 0)
          lines.push({ x: l.bbox.x, y: l.bbox.y, w: l.bbox.w, h: l.bbox.h, size: l.font.size, family: l.font.family, text: l.text })
    const links: PageLink[] = []
    for (const link of page.getLinks()) {
      const [x0, y0, x1, y1] = link.getBounds()
      const box = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
      if (link.isExternal()) {
        const uri = link.getURI()
        if (OPENABLE.test(uri)) links.push({ ...box, uri })
        continue
      }
      let target = -1
      try { target = doc.resolveLink(link) } catch { /* a destination MuPDF can't resolve */ }
      if (target >= 0) links.push({ ...box, page: target })
    }
    return { lines, links }
  } finally {
    page.destroy()
  }
}
