package com.ethran.notable.editor

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import com.artifex.mupdf.fitz.Document
import com.ethran.notable.io.BookLink
import com.ethran.notable.io.BookLinks
import com.ethran.notable.io.BookText
import com.ethran.notable.io.PageLinks
import com.ethran.notable.io.projection.EpubFiles
import io.shipbook.shipbooksdk.ShipBook
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.math.max

private val log = ShipBook.getLogger("LinkTaps")

/** Where the links of a book page are on screen, as [com.ethran.notable.editor.drawing.drawBg] draws the page. */
object LinkHits {
    /**
     * [box] (points from the page's top left corner) on the view: the book page is drawn
     * [pageWidthPx] wide at zoom 1, its top left corner at the page's origin.
     */
    fun toView(box: Rect, links: PageLinks, viewport: PageViewport, pageWidthPx: Int): Rect {
        val s = pageWidthPx / links.width
        val z = viewport.zoom
        return Rect(
            (box.left * s - viewport.scroll.x) * z, (box.top * s - viewport.scroll.y) * z,
            (box.right * s - viewport.scroll.x) * z, (box.bottom * s - viewport.scroll.y) * z,
        )
    }

    /** The link at [at] on the view, or the nearest one within [slopPx] of it. */
    fun linkAt(at: Offset, links: PageLinks, viewport: PageViewport, pageWidthPx: Int, slopPx: Float): BookLink? {
        if (links.width <= 0f) return null
        return links.links
            .map { it to distance(at, toView(it.box, links, viewport, pageWidthPx)) }
            .filter { it.second <= slopPx }
            .minByOrNull { it.second }?.first
    }

    private fun distance(p: Offset, r: Rect): Float {
        val dx = max(max(r.left - p.x, p.x - r.right), 0f)
        val dy = max(max(r.top - p.y, p.y - r.bottom), 0f)
        return Offset(dx, dy).getDistance()
    }
}

/**
 * The links of book pages, read with MuPDF off the main thread and kept: a PDF's page by page, for
 * the [CACHED] pages read last; an EPUB's all at once, since each opening lays the whole book out.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class LinkTaps {
    private val reader = Dispatchers.IO.limitedParallelism(1)
    private val scope = CoroutineScope(SupervisorJob() + reader)
    private val pdfPages = object : LinkedHashMap<Pair<String, Int>, PageLinks>(CACHED, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<Pair<String, Int>, PageLinks>) = size > CACHED
    }
    private var epub: Pair<String, List<PageLinks>>? = null

    fun prefetch(path: String, page: Int) {
        scope.launch { linksOn(path, page) }
    }

    /** [page]'s links; none when the book can't be read. */
    suspend fun linksOn(path: String, page: Int): PageLinks = withContext(reader) {
        if (EpubFiles.isEpub(path)) {
            val pages = epub?.takeIf { it.first == path }?.second
                ?: read(path) { doc -> (0 until doc.countPages()).map { BookLinks.read(doc, it) } }.orEmpty()
                    .also { epub = path to it }
            pages.getOrNull(page) ?: PageLinks.NONE
        } else {
            pdfPages.getOrPut(path to page) { read(path) { BookLinks.read(it, page) } ?: PageLinks.NONE }
        }
    }

    private fun <T> read(path: String, block: (Document) -> T): T? = try {
        BookText.withBook(path, block)
    } catch (e: Exception) {
        log.e("Links of $path not read: ${e.message}", e)
        null
    }

    companion object {
        const val CACHED = 64
    }
}
