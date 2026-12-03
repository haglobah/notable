package com.ethran.notable.io

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class BookLinksTest {
    private val pages = mapOf("#page=5" to 4, "ch2.xhtml#sec" to 11)
    private fun target(uri: String) = BookLinks.targetOf(uri) { pages[it] ?: -1 }

    @Test
    fun web_and_mail_links_open_outside() {
        assertEquals(LinkTarget.Web("https://example.com/a?b=c"), target("https://example.com/a?b=c"))
        assertEquals(LinkTarget.Web("HTTP://EXAMPLE.COM"), target("HTTP://EXAMPLE.COM"))
        assertEquals(LinkTarget.Web("mailto:a@b.org"), target("mailto:a@b.org"))
    }

    @Test
    fun links_without_a_scheme_go_to_the_page_they_resolve_to() {
        assertEquals(LinkTarget.Page(4), target("#page=5"))
        assertEquals(LinkTarget.Page(11), target("ch2.xhtml#sec"))
    }

    @Test
    fun other_schemes_and_unresolved_links_go_nowhere() {
        assertNull(target("file:///etc/passwd"))
        assertNull(target("javascript:alert(1)"))
        assertNull(target("#nameddest=missing"))
    }
}
