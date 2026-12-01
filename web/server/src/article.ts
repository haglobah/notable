/*
 * An HTML page as an EPUB for the Boox (Readings: "Read on the Boox" in Links). Readability finds
 * the article; it is copied into one XHTML chapter through an allowlist of elements and
 * attributes (no scripts, styles, frames, forms or event handlers ever reach the file), with its
 * images fetched and packed in. Readers lay the EPUB out with the fixed layout its entry names
 * (EPUB_LAYOUT), so it pages like any EPUB added by hand.
 */
import { randomUUID } from "node:crypto"
import { parseHTML } from "linkedom"
import { Readability } from "@mozilla/readability"
import { zipSync, strToU8 } from "fflate"
import type { BookMeta, EpubLayout } from "@notable/schema"

/**
 * The Boox's layout, as the PWA (web/app/src/lib/pages.ts) and the Android import
 * (EpubFiles.BOOX_LAYOUT) lay out EPUBs: the Note Air 5C's screen at its physical size.
 */
export const EPUB_LAYOUT: EpubLayout = { w: 446, h: 595, em: 12 }

export type ArticleImage = { href: string; mediaType: string; bytes: Uint8Array }

export type Article = {
  title: string
  byline: string | null
  siteName: string | null
  published: string | null
  language: string | null
  excerpt: string | null
  /** The chapter's body: well-formed XHTML, only allowlisted elements. */
  body: string
  images: ArticleImage[]
}

/** Fetches an image for the article; null when it can't be had (it is left out). */
export type ImageFetcher = (url: string) => Promise<{ bytes: Uint8Array; mediaType: string } | null>

export type ImageLimits = { maxImages: number }

/** Too little text to be an article (a login wall, an app shell, a cookie banner). */
const MIN_TEXT = 200

/** Elements kept as they are (attributes per ATTRS). */
const KEEP = new Set([
  "p", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote", "pre", "code", "em", "strong", "b", "i", "u",
  "s", "sub", "sup", "a", "img", "figure", "figcaption", "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption",
  "br", "hr", "dl", "dt", "dd", "span", "div", "abbr", "cite", "q", "small", "mark", "del", "ins", "time", "kbd", "var", "samp",
])
/** Kept, renamed to a plain block. */
const AS_DIV = new Set(["section", "article", "main", "header", "aside", "details", "summary", "center"])
/** Dropped with everything in them. */
const DROP = new Set([
  "script", "style", "iframe", "frame", "frameset", "object", "embed", "form", "input", "button", "select", "textarea",
  "svg", "math", "video", "audio", "canvas", "noscript", "template", "source", "track", "link", "meta", "head", "title", "nav",
  "dialog", "map", "area", "portal",
])
const VOID = new Set(["br", "hr", "img"])
const ATTRS: Record<string, string[]> = { a: ["href"], img: ["src", "alt"], td: ["colspan", "rowspan"], th: ["colspan", "rowspan"], ol: ["start"] }

const escapeText = (s: string) => s.replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!)
const escapeAttr = (s: string) => s.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!)
/** Characters XML 1.0 can't hold. */
const xmlSafe = (s: string) => s.replace(/[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/gu, "")

const absolute = (href: string, base: string): string | null => {
  try {
    const u = new URL(href, base)
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null
  } catch {
    return null
  }
}

/** The image URL of an <img>: src, or the first candidate of srcset / a lazy loader's data-src. */
const imageSource = (el: Element): string | null => {
  for (const name of ["src", "data-src", "data-original", "data-lazy-src"]) {
    const v = el.getAttribute(name)?.trim()
    if (v && !v.startsWith("data:")) return v
  }
  const srcset = el.getAttribute("srcset") ?? el.getAttribute("data-srcset")
  const first = srcset?.split(",").map(c => c.trim().split(/\s+/)[0]).find(Boolean)
  return first ?? null
}

const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp" }

/**
 * The page's article, or null when it has none worth reading. [fetchImage] is asked for each
 * image, in order, up to `maxImages`; the ones it can't get are left out.
 */
export async function readArticle(html: string, pageUrl: string, fetchImage: ImageFetcher, limits: ImageLimits = { maxImages: 40 }): Promise<Article | null> {
  const { document } = parseHTML(html)
  const language = document.documentElement?.getAttribute("lang")?.trim().slice(0, 35) || null
  const parsed = new Readability(document as unknown as Document, { charThreshold: MIN_TEXT }).parse()
  if (!parsed || !parsed.content || (parsed.textContent ?? "").trim().length < MIN_TEXT) return null

  const { document: content } = parseHTML(`<!doctype html><html><body>${parsed.content}</body></html>`)
  const images: ArticleImage[] = []
  const byUrl = new Map<string, string | null>()

  const imageHref = async (src: string): Promise<string | null> => {
    const url = absolute(src, pageUrl)
    if (!url) return null
    if (byUrl.has(url)) return byUrl.get(url)!
    let href: string | null = null
    if (images.length < limits.maxImages) {
      const got = await fetchImage(url).catch(() => null)
      const ext = got && EXT[got.mediaType]
      if (got && ext) {
        href = `images/${images.length + 1}.${ext}`
        images.push({ href, mediaType: got.mediaType, bytes: got.bytes })
      }
    }
    byUrl.set(url, href)
    return href
  }

  const out: string[] = []
  const walk = async (node: Node): Promise<void> => {
    if (node.nodeType === 3) return void out.push(escapeText(xmlSafe(node.textContent ?? "")))
    if (node.nodeType !== 1) return
    const el = node as Element
    const tag = el.localName.toLowerCase()
    if (DROP.has(tag)) return
    const children = async () => { for (const c of Array.from(el.childNodes)) await walk(c) }
    const name = KEEP.has(tag) ? tag : AS_DIV.has(tag) ? "div" : null
    if (!name) return children()
    const attrs: string[] = []
    if (name === "img") {
      const src = imageSource(el)
      const href = src ? await imageHref(src) : null
      if (!href) {
        const alt = el.getAttribute("alt")?.trim()
        if (alt) out.push(`<em>${escapeText(xmlSafe(alt))}</em>`)
        return
      }
      attrs.push(`src="${escapeAttr(href)}"`, `alt="${escapeAttr(xmlSafe(el.getAttribute("alt") ?? ""))}"`)
    } else {
      for (const a of ATTRS[name] ?? []) {
        let v = el.getAttribute(a)
        if (v === null) continue
        if (a === "href") v = absolute(v, pageUrl)
        else if (!/^\d{1,4}$/.test(v.trim())) v = null
        if (v !== null) attrs.push(`${a}="${escapeAttr(xmlSafe(v.trim()))}"`)
      }
    }
    const open = `<${name}${attrs.length ? " " + attrs.join(" ") : ""}`
    if (VOID.has(name)) return void out.push(`${open}/>`)
    out.push(`${open}>`)
    await children()
    out.push(`</${name}>`)
  }
  for (const c of Array.from(content.body.childNodes)) await walk(c as unknown as Node)

  const clean = (s: string | null | undefined, max = 500) => {
    const t = xmlSafe((s ?? "").replace(/\s+/g, " ").trim()).slice(0, max)
    return t || null
  }
  return {
    title: clean(parsed.title) ?? new URL(pageUrl).hostname,
    byline: clean(parsed.byline, 200),
    siteName: clean(parsed.siteName, 200),
    published: clean(parsed.publishedTime, 40),
    language: clean(parsed.lang, 35) ?? language,
    excerpt: clean(parsed.excerpt, 1000),
    body: out.join(""),
    images,
  }
}

/** The entry's metadata, as an EPUB added by hand would carry it. */
export function articleMeta(a: Article, pageUrl: string): BookMeta {
  return {
    authors: a.byline ? [a.byline] : [],
    series: null,
    seriesIndex: null,
    description: a.excerpt,
    publisher: a.siteName ?? new URL(pageUrl).hostname,
    language: a.language,
    isbn: null,
    published: a.published,
    subjects: [],
  }
}

const STYLE = `body { margin: 0; line-height: 1.45; }
h1 { font-size: 1.6em; line-height: 1.2; margin: 0 0 0.4em; }
h2 { font-size: 1.3em; } h3 { font-size: 1.15em; } h4, h5, h6 { font-size: 1em; }
p { margin: 0 0 0.8em; }
.byline { font-style: italic; margin-bottom: 0.3em; }
.source { font-size: 0.8em; overflow-wrap: anywhere; margin-bottom: 1.5em; }
img { max-width: 100%; height: auto; }
figure { margin: 1em 0; } figcaption { font-size: 0.85em; font-style: italic; }
blockquote { margin: 0.8em 0 0.8em 1.2em; font-style: italic; }
pre { white-space: pre-wrap; font-size: 0.85em; }
table { border-collapse: collapse; font-size: 0.9em; } td, th { border: 1px solid #888; padding: 0.2em 0.4em; }
`

/** A one-chapter EPUB 2 (MuPDF, every reader here, knows 2.0) of [a]: the title, byline, source URL, then the article. */
export function articleEpub(a: Article, title: string, sourceUrl: string): Uint8Array {
  const id = `urn:uuid:${randomUUID()}`
  const t = escapeText(xmlSafe(title))
  const lang = escapeAttr(a.language ?? "en")
  const byline = [a.byline, a.siteName, a.published?.slice(0, 10)].filter(Boolean).map(s => escapeText(s!)).join(" · ")
  const chapter = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${lang}" lang="${lang}">
<head><meta http-equiv="Content-Type" content="text/html; charset=utf-8"/><title>${t}</title><link rel="stylesheet" type="text/css" href="style.css"/></head>
<body>
<h1>${t}</h1>
${byline ? `<p class="byline">${byline}</p>\n` : ""}<p class="source">${escapeText(xmlSafe(sourceUrl))}</p>
${a.body}
</body>
</html>
`
  const meta = (tag: string, v: string | null) => (v ? `    <dc:${tag}>${escapeText(v)}</dc:${tag}>\n` : "")
  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:opf="http://www.idpf.org/2007/opf">
    <dc:identifier id="id">${id}</dc:identifier>
    <dc:title>${t}</dc:title>
    <dc:language>${lang}</dc:language>
${meta("creator", a.byline)}${meta("publisher", a.siteName)}${meta("date", a.published)}${meta("description", a.excerpt)}    <dc:source>${escapeText(xmlSafe(sourceUrl))}</dc:source>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="style" href="style.css" media-type="text/css"/>
    <item id="article" href="article.xhtml" media-type="application/xhtml+xml"/>
${a.images.map((img, i) => `    <item id="img${i + 1}" href="${img.href}" media-type="${img.mediaType}"/>\n`).join("")}  </manifest>
  <spine toc="ncx">
    <itemref idref="article"/>
  </spine>
</package>
`
  const ncx = `<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="${id}"/></head>
  <docTitle><text>${t}</text></docTitle>
  <navMap><navPoint id="p1" playOrder="1"><navLabel><text>${t}</text></navLabel><content src="article.xhtml"/></navPoint></navMap>
</ncx>
`
  const container = `<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>
`
  return zipSync({
    // First and stored, as the EPUB container format wants.
    mimetype: [strToU8("application/epub+zip"), { level: 0 }],
    "META-INF/container.xml": strToU8(container),
    "OEBPS/content.opf": strToU8(opf),
    "OEBPS/toc.ncx": strToU8(ncx),
    "OEBPS/style.css": strToU8(STYLE),
    "OEBPS/article.xhtml": strToU8(chapter),
    ...Object.fromEntries(a.images.map(img => [`OEBPS/${img.href}`, [img.bytes, { level: 0 }] as [Uint8Array, { level: 0 }]])),
  }, { mtime: new Date("2026-01-01T00:00:00Z") })
}
