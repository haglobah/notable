/*
 * Selectable text and clickable links over a document page's bitmap, from its PageText. Each line
 * is one transparent span on the line's box, stretched to the line's width, so a selection
 * covers what it shows. Sizes are in cqw of the layer, so it follows the page's width.
 */
import type { PageText } from "./pageText.ts"

let measurer: CanvasRenderingContext2D | undefined

const FAMILIES: Record<string, string> = { serif: "serif", monospace: "monospace" }

// A selection would show the text in the highlight colour over the bitmap's own.
const STYLE = ".notable-text-layer ::selection{color:transparent;background:rgb(0 100 255 / 0.25)}.notable-text-layer br::selection{background:transparent}"

function addStyle() {
  if (document.getElementById("notable-text-layer-style")) return
  const style = document.createElement("style")
  style.id = "notable-text-layer-style"
  style.textContent = STYLE
  document.head.append(style)
}

/** [onPage] takes the document page an internal link points at. */
export function textLayer(text: PageText, docSize: [number, number], onPage: (docPage: number) => void): HTMLElement {
  const [pw, ph] = docSize
  const pct = (v: number, of: number) => `${(v / of) * 100}%`
  const cqw = (v: number) => `${(v / pw) * 100}cqw`
  addStyle()
  const layer = document.createElement("div")
  layer.className = "notable-text-layer"
  layer.style.cssText = "position:absolute;inset:0;container-type:size;overflow:hidden;line-height:1;color:transparent;cursor:text"
  measurer ??= document.createElement("canvas").getContext("2d")!
  for (const l of text.lines) {
    const family = FAMILIES[l.family] ?? "sans-serif"
    measurer.font = `${l.size}px ${family}`
    const natural = measurer.measureText(l.text).width
    if (!natural) continue
    const span = document.createElement("span")
    span.textContent = l.text
    span.style.cssText = `position:absolute;white-space:pre;transform-origin:0 0;left:${pct(l.x, pw)};top:${pct(l.y, ph)};` +
      `font:${cqw(l.size)}/${l.h / l.size} ${family};transform:scaleX(${l.w / natural})`
    layer.append(span, document.createElement("br"))
  }
  for (const k of text.links) {
    const a = document.createElement("a")
    a.style.cssText = `position:absolute;left:${pct(k.x, pw)};top:${pct(k.y, ph)};width:${pct(k.w, pw)};height:${pct(k.h, ph)};cursor:pointer`
    if (k.uri !== undefined) {
      a.href = k.uri
      a.target = "_blank"
      a.rel = "noopener noreferrer"
      a.title = k.uri
    } else if (k.page !== undefined) {
      const page = k.page
      a.href = "#"
      a.title = `Page ${page + 1}`
      a.onclick = ev => { ev.preventDefault(); onPage(page) }
    }
    layer.append(a)
  }
  return layer
}
