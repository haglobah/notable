/*
 * The PWA in headless Chromium against a real server (the build in dist/, which `npm run e2e`
 * makes first): add a PDF and an EPUB, open each, scroll to the next page. Chromium comes from
 * playwright-core's PLAYWRIGHT_BROWSERS_PATH, or NOTABLE_E2E_CHROMIUM names an executable; without
 * one the tests are skipped.
 *
 * Opening a document used to write the library in a loop (the reader's "opened" effect wrote
 * readAt again at every library change, its own included), repainting every page each time, until
 * the tab ran out of memory: hundreds of library changes and thousands of canvases in seconds.
 */
import { test, describe, before, after } from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { join } from "node:path"
import * as A from "@automerge/automerge"
import { stringifyAutomergeUrl, type DocumentId } from "@automerge/automerge-repo"
import { chromium, type Browser, type Page } from "playwright-core"
import { startHarness, waitFor, type Harness } from "../../server/test/helpers.ts"

const dist = join(import.meta.dirname, "..", "dist")
const fixtures = join(import.meta.dirname, "..", "..", "schema", "fixtures", "book-meta")
const PASSWORD = "correct horse battery"

// Strings in the doc are Automerge ImmutableStrings.
type Lib = { notebooks: Record<string, { title: { toString(): string }; readPage?: number }> }

/**
 * Counts the times a canvas is given a size: each paint of a reader page sets its canvases' size.
 * Past 300 it throws, which ends a runaway before it takes the machine's memory with the tab's.
 */
const countCanvases = () => {
  const w = window as unknown as { canvasSizes: number }
  w.canvasSizes = 0
  const width = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, "width")!
  Object.defineProperty(HTMLCanvasElement.prototype, "width", {
    get: width.get,
    set(v: number) {
      if (v > 0 && ++w.canvasSizes > 300) throw new Error("canvases sized more than 300 times")
      width.set!.call(this, v)
    },
  })
}

/** Whether the first page's background canvas shows something other than white. */
const firstPagePainted = () => {
  const c = document.querySelector<HTMLCanvasElement>('.page[data-page="0"] canvas')
  if (!c || !c.width) return false
  const px = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data
  for (let i = 0; i < px.length; i += 4) if (px[i] < 200 || px[i + 1] < 200 || px[i + 2] < 200) return true
  return false
}

let browser: Browser | undefined
let skip: string | false = false
try {
  browser = await chromium.launch({ executablePath: process.env.NOTABLE_E2E_CHROMIUM || undefined })
} catch (e) {
  skip = `no Chromium for playwright-core: ${(e as Error).message.split("\n")[0]}`
}
if (!skip && !existsSync(join(dist, "index.html"))) skip = "no build in dist/ (npm run build)"

describe("reading in the PWA", { skip }, () => {
  let h: Harness
  let page: Page
  const library = async () => {
    const id = h.server.accounts.userByName("reader")!.libraryDocId!
    const handle = await h.server.repo.find<Lib>(stringifyAutomergeUrl(id as DocumentId))
    return handle.doc()
  }
  /** The library's change count once the browser's writes have reached the server. */
  const settledChanges = async () => {
    let last = -1
    return waitFor(async () => {
      const n = A.getAllChanges(await library()).length
      if (n === last) return n
      last = n
      await new Promise(r => setTimeout(r, 500))
      return null
    }, "the library to settle", 15_000)
  }

  before(async () => {
    h = await startHarness({ staticDir: dist })
    await h.server.accounts.createUser("reader", PASSWORD)
    const context = await browser!.newContext({ viewport: { width: 1000, height: 800 } })
    await context.addInitScript(countCanvases)
    page = await context.newPage()
    await page.goto(h.base)
    await page.fill("#username", "reader")
    await page.fill("#password", PASSWORD)
    await page.click("button[type=submit]")
    await page.getByText("Add PDF or EPUB").waitFor()
  })
  after(async () => {
    await browser?.close()
    await h?.close()
  })

  for (const [file, title] of [["pdf-info.pdf", "Paper: CRDTs"], ["epub2-calibre.epub", "The Left Hand of Darkness"]]) {
    test(`${file}: opens, paints its first page, and writes the library only a few times`, async () => {
      await page.goto(h.base)
      await page.locator("input[type=file]").setInputFiles(join(fixtures, file))
      const card = page.getByText(title).locator("visible=true").first()
      await card.waitFor()
      const before = await settledChanges()
      await page.evaluate(() => { (window as unknown as { canvasSizes: number }).canvasSizes = 0 })

      await card.click()
      await page.waitForFunction(firstPagePainted, undefined, { timeout: 20_000 })
      // The next page becomes the open page a second after it crosses the middle: a library write.
      await page.evaluate(() => document.querySelector('.page[data-page="1"]')!.scrollIntoView())
      const entry = async () => Object.values((await library()).notebooks).find(e => String(e.title) === title)
      await waitFor(async () => (await entry())?.readPage, "the reading position", 15_000)

      // Opened (readAt), the reading position (readPage) and perhaps the page count: never a loop.
      const writes = (await settledChanges()) - before
      assert.ok(writes <= 5, `opening ${file} changed the library ${writes} times`)
      const sizes = await page.evaluate(() => (window as unknown as { canvasSizes: number }).canvasSizes)
      assert.ok(sizes < 60, `the reader sized canvases ${sizes} times`)
    })
  }
})
