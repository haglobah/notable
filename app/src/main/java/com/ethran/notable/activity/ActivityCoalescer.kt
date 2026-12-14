package com.ethran.notable.activity

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

@Serializable
enum class ActivityKind(val intensity: Int) {
    @SerialName("read") Read(2),
    @SerialName("ink") Ink(3),
    @SerialName("open") Open(1),
}

@Serializable
data class ActivitySubject(
    val id: String,
    val title: String,
    /** "notebook", or "document" for a notebook made from a PDF or EPUB. */
    val kind: String,
    val url: String? = null,
)

@Serializable
data class ActivityHints(
    val tags: List<String>? = null,
    val hubs: List<String>? = null,
    /** "reader" or "notebook". */
    val area: String? = null,
)

/** What the owner does something to: the subject of an event and its hints. */
data class ActivityTarget(val subject: ActivitySubject, val hints: ActivityHints? = null)

/** One line of Time's omni log (Flow's `POST /api/time/events`). */
@Serializable
data class ActivityEvent(
    val id: String,
    val source: String = "notable",
    val kind: ActivityKind,
    val at: Long,
    val until: Long? = null,
    val subject: ActivitySubject,
    val hints: ActivityHints? = null,
    val intensity: Int? = null,
)

val activityJson = Json { encodeDefaults = true; explicitNulls = false }

/**
 * Turns what was done when into one event per kind, subject and minute: `at` is the first moment
 * of it in that minute, `until` the last. A minute's event goes out once the minute is over, or
 * earlier when [drain] is forced (the app goes to the background); a forced bucket stays, and goes
 * out again under the same id, wider, if more happens in its minute.
 */
class ActivityCoalescer {
    private class Bucket(val kind: ActivityKind, var target: ActivityTarget, val minute: Long, var first: Long, var last: Long) {
        var changed = true
    }

    private val buckets = LinkedHashMap<String, Bucket>()

    val isEmpty get() = buckets.isEmpty()

    fun point(kind: ActivityKind, target: ActivityTarget, at: Long) = span(kind, target, at, at)

    /** [from] to [to], split at minutes. */
    fun span(kind: ActivityKind, target: ActivityTarget, from: Long, to: Long) {
        if (to < from) return
        var start = from
        while (true) {
            val minute = start / MINUTE_MS
            val end = minOf(to, (minute + 1) * MINUTE_MS - 1)
            add(kind, target, minute, start, end)
            if (end >= to) return
            start = end + 1
        }
    }

    private fun add(kind: ActivityKind, target: ActivityTarget, minute: Long, first: Long, last: Long) {
        val key = "${kind.name}:${target.subject.id}:$minute"
        val b = buckets[key]
        if (b == null) {
            buckets[key] = Bucket(kind, target, minute, first, last)
            return
        }
        if (first >= b.first && last <= b.last && b.target == target) return
        b.first = minOf(b.first, first)
        b.last = maxOf(b.last, last)
        b.target = target
        b.changed = true
    }

    /** The events of the minutes over at [now]; with [force], of the current minute's too. */
    fun drain(device: String, now: Long, force: Boolean = false): List<ActivityEvent> {
        val out = ArrayList<ActivityEvent>()
        val current = now / MINUTE_MS
        val it = buckets.values.iterator()
        while (it.hasNext()) {
            val b = it.next()
            val over = b.minute < current
            if (!over && !force) continue
            if (b.changed) out += event(device, b)
            if (over) it.remove() else b.changed = false
        }
        return out
    }

    private fun event(device: String, b: Bucket) = ActivityEvent(
        id = eventId(device, b.kind, b.target.subject.id, b.minute),
        kind = b.kind,
        at = b.first,
        until = b.last.takeIf { it > b.first },
        subject = b.target.subject,
        hints = b.target.hints,
        intensity = b.kind.intensity,
    )

    companion object {
        const val MINUTE_MS = 60_000L

        fun eventId(device: String, kind: ActivityKind, subjectId: String, minute: Long) =
            "notable:$device:${kind.name.lowercase()}:$subjectId:$minute"
    }
}
