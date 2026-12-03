package com.ethran.notable.editor.canvas

import android.graphics.Rect
import android.os.SystemClock
import android.view.MotionEvent
import androidx.compose.ui.unit.dp
import com.ethran.notable.editor.EditorViewModel
import com.ethran.notable.editor.PageView
import com.ethran.notable.editor.state.Mode
import com.ethran.notable.editor.utils.penExcludedAreas
import com.ethran.notable.ui.convertDpToPixel
import com.onyx.android.sdk.data.note.TouchPoint
import com.onyx.android.sdk.pen.data.TouchPointList
import io.shipbook.shipbooksdk.ShipBook
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlin.math.sin

/**
 * Pen input on a tablet that is not a Boox: the stylus as Android delivers it, in MotionEvents.
 *
 * A gesture runs from pen down to pen up. While it lasts its line is drawn as [LiveInk]; when the
 * pen lifts, its points go to [OnyxInputHandler.commitPenGesture] or
 * [OnyxInputHandler.commitEraseGesture], where a Boox's raw input ends up too, so a stroke, an
 * erase, a selection and a line are made by the same code on every device.
 *
 * The pen erases with its eraser end or while its button is held, as on a Boox; which it is, is
 * decided when the pen goes down.
 */
class StylusInputHandler(
    private val drawCanvas: DrawCanvas,
    private val page: PageView,
    private val viewModel: EditorViewModel,
    private val gestures: OnyxInputHandler,
    private val liveInk: LiveInk,
) {
    private val log = ShipBook.getLogger("StylusInput")
    private val toolbarState get() = viewModel.toolbarState.value

    private var points = ArrayList<TouchPoint>()
    private var pointerId = NO_POINTER
    private var erasing = false

    /** The stylus pointers of [event] are this handler's; the canvas calls it for every such event. */
    fun onTouchEvent(event: MotionEvent) {
        PenDiagnostics.onTouch(event)
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN, MotionEvent.ACTION_POINTER_DOWN -> {
                val index = event.actionIndex
                if (pointerId == NO_POINTER && isPen(event.getToolType(index))) begin(event, index)
            }

            MotionEvent.ACTION_MOVE -> {
                val index = event.findPointerIndex(pointerId)
                if (index >= 0) move(event, index)
            }

            MotionEvent.ACTION_UP, MotionEvent.ACTION_POINTER_UP -> {
                if (pointerId != NO_POINTER && event.getPointerId(event.actionIndex) == pointerId) {
                    if (event.flags and MotionEvent.FLAG_CANCELED != 0) cancel("canceled") else end(event)
                }
            }

            MotionEvent.ACTION_CANCEL -> if (pointerId != NO_POINTER) cancel("cancel")
        }
    }

    private fun begin(event: MotionEvent, index: Int) {
        val x = event.getX(index)
        val y = event.getY(index)
        val state = toolbarState
        if (!state.isDrawing) return PenDiagnostics.ignored("not drawing")
        if (excludedAreas().any { it.contains(x.toInt(), y.toInt()) }) return PenDiagnostics.ignored("off the page")

        pointerId = event.getPointerId(index)
        erasing = event.getToolType(index) == MotionEvent.TOOL_TYPE_ERASER ||
            event.buttonState and (MotionEvent.BUTTON_STYLUS_PRIMARY or MotionEvent.BUTTON_STYLUS_SECONDARY) != 0
        points = ArrayList()
        gestures.penDown()
        // Every sample as it arrives, not batched to the next frame: the live ink follows them.
        drawCanvas.requestUnbufferedDispatch(event)

        val zoom = page.viewport.value.zoom
        val style = when {
            erasing || state.mode == Mode.Erase -> LiveInkStyle.eraser(state.eraser, zoom)
            state.mode == Mode.Select -> LiveInkStyle.lasso
            else -> LiveInkStyle.pen(state.pen, state.activePenSetting.color, state.activePenSetting.strokeSize, zoom)
        }
        val first = sample(event, index, NOW)
        points.add(first)
        liveInk.begin(style, first.x, first.y, first.pressure)
    }

    private fun move(event: MotionEvent, index: Int) {
        for (h in 0 until event.historySize) add(sample(event, index, h))
        add(sample(event, index, NOW))
    }

    private fun add(point: TouchPoint) {
        val last = points.last()
        if (last.x == point.x && last.y == point.y && last.pressure == point.pressure) return
        points.add(point)
        liveInk.lineTo(point.x, point.y, point.pressure)
    }

    private fun end(event: MotionEvent) {
        val index = event.findPointerIndex(pointerId)
        // Lifting, a pen reports no pressure: the point is only new when the pen moved since.
        if (index >= 0) {
            val last = points.last()
            val up = sample(event, index, NOW)
            if (up.x != last.x || up.y != last.y) {
                up.pressure = last.pressure
                add(up)
            }
        }
        val plist = TouchPointList(points)
        pointerId = NO_POINTER
        // Before the gesture is committed: committing may post the page, which takes the ink off.
        liveInk.end()
        PenDiagnostics.gesture(if (erasing) "erase" else toolbarState.mode.name.lowercase())
        if (erasing) gestures.commitEraseGesture(plist) else gestures.commitPenGesture(plist)
    }

    private fun cancel(why: String) {
        pointerId = NO_POINTER
        liveInk.end()
        PenDiagnostics.gesture("dropped: $why")
        log.i("pen gesture dropped: $why")
    }

    /** The sample of [event]'s pointer at [index]: its [history]th batched one, or the newest. */
    private fun sample(event: MotionEvent, index: Int, history: Int): TouchPoint {
        val now = history == NOW
        fun axis(axis: Int) =
            if (now) event.getAxisValue(axis, index) else event.getHistoricalAxisValue(axis, index, history)

        val (tiltX, tiltY) = tiltXY(axis(MotionEvent.AXIS_TILT), axis(MotionEvent.AXIS_ORIENTATION))
        val uptime = if (now) event.eventTime else event.getHistoricalEventTime(history)
        return TouchPoint(
            axis(MotionEvent.AXIS_X),
            axis(MotionEvent.AXIS_Y),
            // 0 to 1 on a calibrated pen; GeometryExtensions' toStrokePoint clamps the rest.
            axis(MotionEvent.AXIS_PRESSURE),
            axis(MotionEvent.AXIS_SIZE),
            tiltX,
            tiltY,
            // Wall clock, as the firmware's points are: scribble to erase compares them with it.
            uptime + (System.currentTimeMillis() - SystemClock.uptimeMillis()),
        )
    }

    /** As a Boox's raw drawing is set up (updateActiveSurface): not on the toolbar, not on a floating control. */
    private fun excludedAreas(): List<Rect> {
        val toolbarHeight =
            if (toolbarState.isToolbarOpen) convertDpToPixel(40.dp, drawCanvas.context).toInt() else 0
        return penExcludedAreas(drawCanvas, toolbarHeight, CanvasEventBus.floatingControl.value)
    }

    private fun isPen(toolType: Int) =
        toolType == MotionEvent.TOOL_TYPE_STYLUS || toolType == MotionEvent.TOOL_TYPE_ERASER

    private companion object {
        const val NO_POINTER = -1
        /** [sample]'s history index for the event's newest sample. */
        const val NOW = -1
    }
}

/**
 * A pen's lean as a stroke point stores it: degrees along x and along y, from Android's two
 * angles, [tilt] from upright (0 to π/2) and [orientation], the direction it leans in (0: up the
 * screen, clockwise, in radians).
 */
internal fun tiltXY(tilt: Float, orientation: Float): Pair<Int, Int> {
    val lean = sin(tilt)
    val upright = cos(tilt)
    val x = Math.toDegrees(atan2(sin(-orientation) * lean, upright).toDouble()).roundToInt()
    val y = Math.toDegrees(atan2(cos(-orientation) * lean, upright).toDouble()).roundToInt()
    return x to y
}
