import { test } from "node:test"
import assert from "node:assert/strict"
import * as mupdf from "mupdf"
import { pageTextOf } from "../src/pageText.ts"
import { makePdf } from "./files.ts"

function withLinks(links: [mupdf.Rect, string][]) {
  const doc = mupdf.Document.openDocument(makePdf(3), "application/pdf") as mupdf.PDFDocument
  const page = doc.loadPage(0)
  for (const [box, uri] of links) page.createLink(box, uri)
  return mupdf.Document.openDocument(doc.saveToBuffer("").asUint8Array(), "application/pdf")
}

test("a page's lines carry their text and box in document points", () => {
  const doc = mupdf.Document.openDocument(makePdf(2), "application/pdf")
  const { lines, links } = pageTextOf(doc, 1)
  assert.equal(lines.length, 1)
  assert.equal(lines[0].text, "Page 2")
  assert.equal(lines[0].size, 24)
  assert.ok(Math.abs(lines[0].x - 72) < 1 && lines[0].y > 90 && lines[0].y < 130, JSON.stringify(lines[0]))
  assert.deepEqual(links, [])
})

test("links out keep their address, links in their document page, others are dropped", () => {
  const doc = withLinks([
    [[72, 100, 200, 120], "https://example.com/a"],
    [[72, 130, 200, 150], "#page=3"],
    [[72, 160, 200, 180], "javascript:alert(1)"],
    [[72, 190, 200, 210], "mailto:a@example.com"],
  ])
  const { links } = pageTextOf(doc, 0)
  assert.deepEqual(links.map(l => l.uri ?? l.page), ["https://example.com/a", 2, "mailto:a@example.com"])
  assert.deepEqual([links[0].x, links[0].y, links[0].w, links[0].h].map(Math.round), [72, 100, 128, 20])
})
