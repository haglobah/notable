package com.ethran.notable.io

import androidx.annotation.WorkerThread
import androidx.compose.ui.geometry.Rect
import com.artifex.mupdf.fitz.Document

/** Where a link in a book goes. */
sealed interface LinkTarget {
    /** A page of the same book, as the notebook numbers the book's pages. */
    data class Page(val index: Int) : LinkTarget

    /** An http(s) or mailto link, for the system to open. */
    data class Web(val uri: String) : LinkTarget
}

/** A link on a book page: [box] in points from the page's top left corner. */
data class BookLink(val box: Rect, val target: LinkTarget)

/** The links of one book page, [width] points wide. */
data class PageLinks(val width: Float, val links: List<BookLink>) {
    companion object {
        val NONE = PageLinks(0f, emptyList())
    }
}

object BookLinks {
    private val SCHEME = Regex("^([a-zA-Z][a-zA-Z0-9+.-]*):")
    private val WEB_SCHEMES = setOf("http", "https", "mailto")

    /**
     * [uri]'s target: a web link, a page of the book ([pageOf] resolves a link without a scheme,
     * -1 when it can't), or null for anything else (file:, javascript:, a page that isn't there).
     */
    fun targetOf(uri: String, pageOf: (String) -> Int): LinkTarget? {
        val scheme = SCHEME.find(uri)?.groupValues?.get(1)?.lowercase()
        if (scheme != null) return if (scheme in WEB_SCHEMES) LinkTarget.Web(uri) else null
        return pageOf(uri).takeIf { it >= 0 }?.let { LinkTarget.Page(it) }
    }

    /** The links of [page] of [doc]. @throws Exception from MuPDF */
    @WorkerThread
    fun read(doc: Document, page: Int): PageLinks {
        if (page !in 0 until doc.countPages()) return PageLinks.NONE
        val p = doc.loadPage(page)
        try {
            val bounds = p.bounds
            val links = p.links.orEmpty().mapNotNull { link ->
                val uri = link.uri ?: return@mapNotNull null
                val target = targetOf(uri) {
                    runCatching { doc.pageNumberFromLocation(doc.resolveLink(it)) }.getOrDefault(-1)
                } ?: return@mapNotNull null
                val b = link.bounds
                BookLink(Rect(b.x0 - bounds.x0, b.y0 - bounds.y0, b.x1 - bounds.x0, b.y1 - bounds.y0), target)
            }
            return PageLinks(bounds.x1 - bounds.x0, links)
        } finally {
            p.destroy()
        }
    }
}
