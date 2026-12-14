package com.ethran.notable.activity

import android.content.Context
import android.util.Log
import com.ethran.notable.data.datastore.GlobalAppSettings
import com.ethran.notable.di.ApplicationScope
import com.ethran.notable.flow.FlowClient
import com.ethran.notable.flow.FlowError
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.io.File
import java.io.IOException
import java.util.UUID
import javax.inject.Inject
import javax.inject.Singleton

private const val TAG = "ActivityShipper"

/** What the editor tells about the owner's doing; [None] where nothing listens (tests). */
interface EditorActivity {
    /** The editor shows a page of [target] (null: a page of no notebook); [document]: it shows a PDF or EPUB page. */
    fun pageShown(target: ActivityTarget?, document: Boolean, at: Long)

    fun closed(at: Long)

    /** A stroke was drawn or erased on the shown page. */
    fun inked(at: Long)

    object None : EditorActivity {
        override fun pageShown(target: ActivityTarget?, document: Boolean, at: Long) = Unit
        override fun closed(at: Long) = Unit
        override fun inked(at: Long) = Unit
    }
}

/**
 * Sends what the owner reads and writes here to Time (time.humane.tools), through Flow's
 * `POST /api/time/events`, with the session the logs use: notebooks opened, ink, and reading, which
 * is a PDF or EPUB page shown for [READ_AFTER_MS] while the app is in front, on through the
 * page turns after it, up to [MAX_PAGE_MS] after the last turn or stroke.
 *
 * Events are made per kind, notebook and minute ([ActivityCoalescer]), appended as JSON lines to
 * an outbox file (at most [MAX_OUTBOX], the newest kept) and posted every [INTERVAL_MS] and when
 * the app goes to the background. Signed out or offline, they wait; a batch Flow refuses (a 4xx
 * but those in [WAIT]) is dropped. Off with Settings → Debug → "Send activity to Time" (`shipActivity`).
 */
@Singleton
class ActivityShipper @Inject constructor(
    @param:ApplicationContext context: Context,
    @param:ApplicationScope private val scope: CoroutineScope,
    private val flow: FlowClient,
) : EditorActivity {
    private val dir = File(context.filesDir, "activity")
    private val outbox = File(dir, "outbox.jsonl")
    private val sending = File(dir, "sending.jsonl")
    private val deviceFile = File(dir, "device")
    private val device by lazy {
        runCatching { deviceFile.readText().trim() }.getOrNull()?.takeIf { it.isNotEmpty() }
            ?: UUID.randomUUID().toString().also { dir.mkdirs(); deviceFile.writeText(it) }
    }
    private val files = Mutex()

    private val lock = Any()
    private val coalescer = ActivityCoalescer()
    private var target: ActivityTarget? = null
    private var document = false
    private var visible = false
    private var closedAt = 0L
    /** Since when the shown document page is in front; null when none is. */
    private var pageSince: Long? = null
    /** While reading: up to when it is in the coalescer. */
    private var readTo: Long? = null
    private var lastTurn = 0L

    private val on get() = GlobalAppSettings.current.shipActivity

    fun start() {
        scope.launch(Dispatchers.IO) {
            while (isActive) {
                delay(INTERVAL_MS)
                flushAndShip(force = false)
            }
        }
    }

    /** The app came to the front or went to the background (or the screen off). */
    fun foreground(shown: Boolean) {
        val now = System.currentTimeMillis()
        synchronized(lock) {
            visible = shown
            if (shown) {
                if (target != null && document) {
                    pageSince = now
                    lastTurn = now
                }
            } else {
                settle(now)
                pageSince = null
                readTo = null
            }
        }
        if (!shown) scope.launch(Dispatchers.IO) { flushAndShip(force = true) }
    }

    override fun pageShown(target: ActivityTarget?, document: Boolean, at: Long) {
        if (!on) return
        synchronized(lock) {
            if (at <= closedAt) return
            settle(at)
            val same = target != null && this.target?.subject?.id == target.subject.id
            if (target != null && !same) coalescer.point(ActivityKind.Open, target, at)
            val reading = same && document && readTo != null && at - lastTurn <= MAX_PAGE_MS
            this.target = target
            this.document = document
            lastTurn = at
            readTo = if (reading) at else null
            pageSince = if (document && visible && target != null) at else null
        }
    }

    override fun closed(at: Long) {
        synchronized(lock) {
            settle(at)
            closedAt = at
            target = null
            pageSince = null
            readTo = null
        }
    }

    override fun inked(at: Long) {
        if (!on) return
        synchronized(lock) {
            val t = target ?: return
            coalescer.point(ActivityKind.Ink, t, at)
            lastTurn = at
        }
    }

    /** Puts the reading up to [now] into the coalescer. */
    private fun settle(now: Long) {
        val since = pageSince ?: return
        val t = target ?: return
        if (readTo == null && now - since >= READ_AFTER_MS) readTo = since
        val from = readTo ?: return
        val to = minOf(now, lastTurn + MAX_PAGE_MS)
        if (to <= from) return
        coalescer.span(ActivityKind.Read, t, from, to)
        readTo = to
    }

    private suspend fun flushAndShip(force: Boolean) {
        runCatching {
            flush(force)
            ship()
        }.onFailure { Log.w(TAG, "activity not shipped: ${it.message}") }
    }

    private suspend fun flush(force: Boolean) {
        val now = System.currentTimeMillis()
        val events = synchronized(lock) {
            settle(now)
            if (coalescer.isEmpty) return
            coalescer.drain(device, now, force)
        }
        if (events.isEmpty() || !on) return
        val lines = events.joinToString("") { activityJson.encodeToString(ActivityEvent.serializer(), it) + "\n" }
        files.withLock {
            dir.mkdirs()
            outbox.appendText(lines)
            if (outbox.length() > MAX_OUTBOX) keepTail(outbox, MAX_OUTBOX / 2)
        }
    }

    private suspend fun ship() = files.withLock {
        if (!on) return@withLock
        if (!sending.exists() && outbox.length() > 0) {
            if (!outbox.renameTo(sending)) throw IOException("could not move the outbox")
        }
        if (!sending.exists()) return@withLock
        // A line cut short by a kill would make Flow refuse its whole batch.
        var rest = sending.readLines().filter { it.startsWith("{") && it.endsWith("}") }
        try {
            while (rest.isNotEmpty()) {
                val batch = rest.take(MAX_BATCH)
                val body = batch.joinToString(",", "{\"events\":[", "]}")
                val sent = try {
                    flow.postActivity(body)
                } catch (e: FlowError) {
                    val code = e.code ?: throw e
                    if (code !in 400..499 || code in WAIT) throw e
                    Log.w(TAG, "Flow refused ${batch.size} activity events, dropped: HTTP ${e.code} ${e.message}")
                    true
                }
                if (!sent) break
                rest = rest.drop(batch.size)
            }
        } finally {
            if (rest.isEmpty()) sending.delete() else sending.writeText(rest.joinToString("") { it + "\n" })
        }
    }

    private fun keepTail(file: File, bytes: Long) {
        val tail = file.inputStream().use { input ->
            input.skip(file.length() - bytes)
            input.readBytes()
        }
        val start = tail.indexOf('\n'.code.toByte()) + 1
        file.writeBytes(tail.copyOfRange(start, tail.size))
        Log.w(TAG, "activity outbox full: older events dropped")
    }

    private companion object {
        const val INTERVAL_MS = 60_000L
        const val READ_AFTER_MS = 20_000L
        const val MAX_PAGE_MS = 15 * 60_000L
        const val MAX_BATCH = 500
        const val MAX_OUTBOX = 4L * 1024 * 1024
        /** Not a refusal: signed out, a timeout, too many, or a Flow without the route yet. */
        val WAIT = setOf(401, 404, 408, 429)
    }
}
