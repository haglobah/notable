package com.ethran.notable.sync.automerge

import com.ethran.notable.data.LocalChange
import org.automerge.AmValue
import org.automerge.Document
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.time.Instant
import java.util.Date

/**
 * Entries sent from Links (Readings) carry `sourceUrl`, `linksWorkId` and `ratedAt`. The app
 * doesn't know them, but every edit it makes of an entry must keep them: edits set single fields,
 * nothing puts an existing entry's map again. TS writes `library-links-v1.automerge`; this test
 * edits it the ways the app does and writes `library-links-edited-from-kotlin.automerge` (with
 * `UPDATE_FIXTURES=1`), which web/schema/test/links.test.ts reads back.
 */
class LinksFieldsTest {
    @get:Rule
    val tmp = TemporaryFolder()

    private fun fixture(name: String) = File(FixturePaths.dir, name)
    private val expected = FixtureJson.library(fixture("library-links-v1.json"))
    private fun tsDoc() = Document.load(fixture("library-links-v1.automerge").readBytes())

    private fun date(s: String): Date = Date.from(Instant.parse(s))

    /** The Links keys of an entry as the doc holds them, raw. */
    private data class LinksKeys(val sourceUrl: String?, val linksWorkId: String?, val ratedAt: Date?)

    private fun linksKeys(doc: Document, id: String): LinksKeys {
        val e = AutomergeSchema.entryObjOrNull(doc, id) ?: error("no entry $id")
        fun get(k: String): AmValue? = doc.get(e, k).orElse(null)
        return LinksKeys(
            (get("sourceUrl") as AmValue.Str?)?.value,
            (get("linksWorkId") as AmValue.Str?)?.value,
            (get("ratedAt") as AmValue.Timestamp?)?.value,
        )
    }

    private val article = LinksKeys(
        "https://example.org/essays/synthesis?ref=links#top", "8f1c2a3e-6b7d-4e5f-9a0b-1c2d3e4f5a6b", date("2026-12-01T07:59:00.123Z"),
    )
    private val paper = LinksKeys("https://example.org/local-first.pdf", "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", null)

    private fun assertKept(doc: Document) {
        assertEquals(article, linksKeys(doc, "l-article"))
        assertEquals(paper, linksKeys(doc, "l-paper"))
        assertEquals(LinksKeys(null, null, null), linksKeys(doc, "b-unstamped"))
    }

    @Test
    fun reads_the_ts_written_links_library_ignoring_the_links_keys() {
        val doc = tsDoc()
        assertEquals(expected, AutomergeSchema.readLibrary(doc))
        assertKept(doc)
    }

    @Test
    fun the_schema_edits_keep_the_links_keys() {
        val doc = tsDoc()
        editWithSchema(doc, "l-article")
        editWithSchema(doc, "l-paper")
        assertKept(doc)
        assertKept(Document.load(doc.save()))
        val e = AutomergeSchema.readLibrary(doc).notebooks.getValue("l-paper")
        assertEquals("Local-first software (2019)", e.title)
        assertNull(e.folderId)
        assertEquals(6, e.rating)
        assertEquals(30, e.pageCount)
        assertEquals(4, e.readPage)
    }

    @Test
    fun putting_an_existing_entry_again_would_drop_them() {
        // Why no write path may do it (Migration puts only entries the library lacks).
        val doc = tsDoc()
        val (_, notebooks) = AutomergeSchema.libraryMapsOf(doc)
        doc.startTransaction().apply { AutomergeSchema.putNotebookEntry(this, notebooks, expected.notebooks.getValue("l-article")); commit() }
        assertEquals(expected, AutomergeSchema.readLibrary(doc))
        assertEquals(LinksKeys(null, null, null), linksKeys(doc, "l-article"))
    }

    /** Every single-field setter of an entry, as the writer and the reader call them. */
    private fun editWithSchema(doc: Document, id: String) {
        val title = AutomergeSchema.readLibrary(doc).notebooks.getValue(id).title
        val e = AutomergeSchema.entryObjOrNull(doc, id)!!
        doc.startTransaction().apply {
            AutomergeSchema.setEntryFields(this, e, "$title (2019)", null, false, date("2026-12-02T10:00:00Z"))
            AutomergeSchema.setEntryFields(this, e, null, null, true, null)
            AutomergeSchema.setRating(this, e, 6)
            AutomergeSchema.setReadAt(this, e, date("2026-12-02T10:01:00Z"))
            AutomergeSchema.setFinishedAt(this, e, date("2026-12-02T10:02:00Z"))
            AutomergeSchema.setFinishedAt(this, e, null)
            AutomergeSchema.setReading(doc, this, e, 30, 4)
            AutomergeSchema.setQueuedAt(this, e, date("2026-12-02T10:03:00Z"))
            AutomergeSchema.setTrashedAt(this, e, date("2026-12-02T10:04:00Z"))
            AutomergeSchema.setTrashedAt(this, e, null) // restored from the trash
            commit()
        }
    }

    /**
     * The TS library as this device's Room got it from the projector, with a notebook doc for each
     * Links entry (the fixture's docUrls are placeholders).
     */
    private fun device(): Device {
        val docs = MemoryLocalDocs(linkedMapOf(MemoryLocalDocs.LIBRARY to tsDoc()))
        for (id in listOf("l-article", "l-paper")) {
            val pages = listOf("$id-p1", "$id-p2").associateWith { amPage(it) }
            docs.docs[expected.notebooks.getValue(id).docUrl] = AutomergeSchema.newNotebookDocument(
                AmNotebook(id, "$id-p1", AmBackground("native", "blank", null), pages.keys.toList(), pages, canvasWidth = 1860.0),
            )
        }
        return Device(tmp, docs).apply {
            files.available += expected.notebooks.values.mapNotNull { e ->
                when (val s = e.source) {
                    is AmSource.Pdf -> s.blob
                    is AmSource.Epub -> s.blob
                    AmSource.None -> null
                }
            }
            project()
            assertNotNull("projected into Room", room.sink.notebooks["l-article"])
            assertNotNull(room.sink.notebooks["l-paper"])
        }
    }

    @Test
    fun the_writers_edits_keep_the_links_keys() {
        val d = device()
        val lib = d.docs.docs.getValue(MemoryLocalDocs.LIBRARY)
        val at = 1_796_000_000_000L
        for (id in listOf("l-article", "l-paper")) {
            // A Room edit of the whole row, as the editor and the library screen make.
            d.edit(LocalChange.NotebookUpserted(d.room.sink.notebooks.getValue(id).let { it.copy(title = it.title + " (ed.)") }))
            d.edit(LocalChange.NotebookRenamed(id, "Renamed $id"))
            d.edit(LocalChange.NotebookMoved(id, null))
            d.edit(LocalChange.NotebookMoved(id, "f-links"))
            d.edit(LocalChange.NotebookRead(id, at))
            d.edit(LocalChange.NotebookFinished(id, at + 1000))
            d.edit(LocalChange.NotebookFinished(id, null))
            d.edit(LocalChange.NotebookRated(id, 7))
            d.edit(LocalChange.NotebookRated(id, null))
            d.edit(LocalChange.NotebookRated(id, 9))
            d.edit(LocalChange.NotebookQueued(id, at + 2000))
            d.edit(LocalChange.NotebookQueued(id, null))
            d.edit(LocalChange.NotebookTrashed(id, at + 3000))
            d.edit(LocalChange.NotebookTrashed(id, null)) // restored from the trash
            d.edit(LocalChange.OpenPageChanged(id, "$id-p2"))
            d.edit(LocalChange.ReadingSynced(id))
            d.edit(LocalChange.NotebookBackgroundChanged(id, "native", "lined"))
            d.edit(LocalChange.PageTouched("$id-p1", at + 120_000))
            assertKept(lib)
        }
        // Migration skips entries the library has: it never puts one again.
        val report = d.writer.migrateAll()
        assertTrue(report.toString(), report.alreadyDone.containsAll(listOf("l-article", "l-paper")))
        // And the projector takes the result back into Room without trouble.
        d.project()
        assertKept(lib)

        val e = AutomergeSchema.readLibrary(lib).notebooks.getValue("l-article")
        assertEquals("Renamed l-article", e.title)
        assertEquals("f-links", e.folderId)
        assertEquals(9, e.rating)
        assertEquals(Date(at), e.readAt)
        assertNull(e.finishedAt)
        assertNull(e.trashedAt)
        assertEquals(2, e.pageCount)
        assertEquals(1, e.readPage)
        assertNotEquals(expected.notebooks.getValue("l-article"), e)

        val name = "library-links-edited-from-kotlin.automerge"
        if (FixturePaths.update) fixture(name).writeBytes(lib.save())
        if (fixture(name).exists()) {
            val written = Document.load(fixture(name).readBytes())
            assertKept(written)
            assertEquals("Renamed l-article", AutomergeSchema.readLibrary(written).notebooks.getValue("l-article").title)
        }
    }
}
