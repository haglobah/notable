package com.ethran.notable.editor.canvas

import android.os.SystemClock
import android.view.MotionEvent

/**
 * Whether a pen is at the screen: touching it, or hovering just over it. A hand that holds a pen
 * rests on the glass, and what it touches is not a finger gesture: while the pen is near, the
 * page's gestures ignore touch (gestures/EditorGestureReceiver.kt).
 *
 * A Boox's firmware tells hand from finger itself, so there nothing reports to this and
 * [isNear] stays false. Elsewhere MainActivity reports every motion event.
 */
object PenPresence {
    @Volatile private var down = false
    @Volatile private var seenAt = Long.MIN_VALUE / 2

    /** Any motion event of the window, touch or hover. */
    fun onMotionEvent(event: MotionEvent) {
        val pen = (0 until event.pointerCount).any {
            val tool = event.getToolType(it)
            tool == MotionEvent.TOOL_TYPE_STYLUS || tool == MotionEvent.TOOL_TYPE_ERASER
        }
        if (!pen) return
        seenAt = event.eventTime
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN, MotionEvent.ACTION_POINTER_DOWN, MotionEvent.ACTION_MOVE -> down = true
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> down = false
        }
    }

    fun isNear(): Boolean = down || SystemClock.uptimeMillis() - seenAt < NEAR_MS

    /** How long after its last event a pen still counts as near: it reports many times a frame. */
    private const val NEAR_MS = 200L
}
