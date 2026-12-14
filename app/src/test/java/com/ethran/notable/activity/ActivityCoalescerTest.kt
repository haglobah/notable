package com.ethran.notable.activity

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ActivityCoalescerTest {
    private val book = ActivityTarget(ActivitySubject("nb1", "Book", "document"), ActivityHints(area = "reader"))
    private val minute = 29_000_000L * 60_000L

    @Test
    fun `strokes in a minute are one event from the first to the last`() {
        val c = ActivityCoalescer()
        c.point(ActivityKind.Ink, book, minute + 5_000)
        c.point(ActivityKind.Ink, book, minute + 40_000)
        c.point(ActivityKind.Ink, book, minute + 20_000)
        assertTrue("the minute isn't over", c.drain("d", minute + 50_000).isEmpty())
        val events = c.drain("d", minute + 60_000)
        assertEquals(1, events.size)
        val e = events.single()
        assertEquals("notable:d:ink:nb1:29000000", e.id)
        assertEquals(minute + 5_000, e.at)
        assertEquals(minute + 40_000, e.until)
        assertEquals(3, e.intensity)
        assertTrue(c.isEmpty)
    }

    @Test
    fun `a span is split at minutes`() {
        val c = ActivityCoalescer()
        c.span(ActivityKind.Read, book, minute + 50_000, minute + 130_000)
        val events = c.drain("d", minute + 180_000)
        assertEquals(listOf(minute + 50_000, minute + 60_000, minute + 120_000), events.map { it.at })
        assertEquals(listOf(minute + 59_999, minute + 119_999, minute + 130_000), events.map { it.until })
        assertEquals(listOf(29_000_000L, 29_000_001L, 29_000_002L), events.map { it.id.substringAfterLast(':').toLong() })
    }

    @Test
    fun `a forced minute goes out again under the same id, wider, only if it grew`() {
        val c = ActivityCoalescer()
        c.point(ActivityKind.Ink, book, minute + 1_000)
        val first = c.drain("d", minute + 2_000, force = true).single()
        assertNull("one moment has no until", first.until)
        assertTrue(c.drain("d", minute + 3_000, force = true).isEmpty())
        c.point(ActivityKind.Ink, book, minute + 30_000)
        val again = c.drain("d", minute + 61_000).single()
        assertEquals(first.id, again.id)
        assertEquals(minute + 1_000, again.at)
        assertEquals(minute + 30_000, again.until)
    }

    @Test
    fun `kinds and notebooks are events of their own`() {
        val other = book.copy(subject = book.subject.copy(id = "nb2"))
        val c = ActivityCoalescer()
        c.point(ActivityKind.Open, book, minute)
        c.point(ActivityKind.Ink, book, minute + 1)
        c.point(ActivityKind.Ink, other, minute + 2)
        val ids = c.drain("d", minute + 60_000).map { it.id }.toSet()
        assertEquals(setOf("notable:d:open:nb1:29000000", "notable:d:ink:nb1:29000000", "notable:d:ink:nb2:29000000"), ids)
    }

    @Test
    fun `an event is written as Time reads it`() {
        val c = ActivityCoalescer()
        c.point(ActivityKind.Open, book, minute)
        val json = activityJson.encodeToString(ActivityEvent.serializer(), c.drain("d", minute + 60_000).single())
        assertEquals(
            """{"id":"notable:d:open:nb1:29000000","source":"notable","kind":"open","at":$minute,""" +
                """"subject":{"id":"nb1","title":"Book","kind":"document"},"hints":{"area":"reader"},"intensity":1}""",
            json,
        )
    }
}
