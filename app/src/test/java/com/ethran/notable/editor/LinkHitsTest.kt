package com.ethran.notable.editor

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import com.ethran.notable.data.model.BackgroundType
import com.ethran.notable.io.BookLink
import com.ethran.notable.io.LinkTarget
import com.ethran.notable.io.PageLinks
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class LinkHitsTest {
    // A 600 pt wide page drawn 1200 px wide: 2 px per point at zoom 1.
    private val web = BookLink(Rect(100f, 50f, 200f, 60f), LinkTarget.Web("https://example.com"))
    private val toc = BookLink(Rect(100f, 64f, 200f, 74f), LinkTarget.Page(7))
    private val links = PageLinks(600f, listOf(web, toc))

    @Test
    fun a_link_is_drawn_where_the_background_puts_its_points() {
        assertEquals(Rect(200f, 100f, 400f, 120f), LinkHits.toView(web.box, links, PageViewport(), 1200))
        val scrolled = PageViewport(scroll = Offset(50f, 80f), zoom = 1.5f)
        assertEquals(Rect(225f, 30f, 525f, 60f), LinkHits.toView(web.box, links, scrolled, 1200))
    }

    @Test
    fun a_tap_inside_a_link_hits_it() {
        assertEquals(web, LinkHits.linkAt(Offset(300f, 110f), links, PageViewport(), 1200, 0f))
        assertEquals(toc, LinkHits.linkAt(Offset(300f, 140f), links, PageViewport(), 1200, 0f))
    }

    @Test
    fun a_tap_beside_every_link_hits_none() {
        assertNull(LinkHits.linkAt(Offset(100f, 110f), links, PageViewport(), 1200, 12f))
        assertNull(LinkHits.linkAt(Offset(300f, 300f), links, PageViewport(), 1200, 12f))
    }

    @Test
    fun a_tap_just_off_a_link_hits_the_nearest_within_the_slop() {
        // 4 px below the web link's bottom (120), 4 px above the toc link's top (128): a tie goes to the first.
        assertEquals(web, LinkHits.linkAt(Offset(300f, 123f), links, PageViewport(), 1200, 6f))
        assertEquals(toc, LinkHits.linkAt(Offset(300f, 126f), links, PageViewport(), 1200, 6f))
        assertNull(LinkHits.linkAt(Offset(300f, 99f), links, PageViewport(), 1200, 0f))
    }

    @Test
    fun a_tap_on_a_zoomed_and_scrolled_page_hits_the_link_under_it() {
        val viewport = PageViewport(scroll = Offset(50f, 80f), zoom = 1.5f)
        assertEquals(web, LinkHits.linkAt(Offset(230f, 35f), links, viewport, 1200, 0f))
        assertNull(LinkHits.linkAt(Offset(300f, 110f), links, viewport, 1200, 0f))
    }

    @Test
    fun a_page_without_a_size_has_no_links() {
        assertNull(LinkHits.linkAt(Offset(300f, 110f), PageLinks(0f, listOf(web)), PageViewport(), 1200, 6f))
    }

    @Test
    fun the_book_page_of_a_notebook_page() {
        assertEquals(3, BookPages.bookPage(BackgroundType.Pdf(3), 9))
        assertEquals(9, BookPages.bookPage(BackgroundType.AutoPdf, 9))
        assertNull(BookPages.bookPage(BackgroundType.AutoPdf, -1))
        assertNull(BookPages.bookPage(BackgroundType.Native, 2))
        assertNull(BookPages.bookPage(null, 2))
    }
}
