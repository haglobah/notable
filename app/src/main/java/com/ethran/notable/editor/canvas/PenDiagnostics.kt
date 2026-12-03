package com.ethran.notable.editor.canvas

import android.os.Build
import android.view.InputDevice
import android.view.MotionEvent
import io.shipbook.shipbooksdk.ShipBook
import java.util.Locale
import kotlin.math.hypot

/**
 * What a tablet's pen reports, written to the log (tag PenInput), which Settings → Debug ships:
 * once what the digitizer says about itself, then a line per pen gesture. Pens differ in what
 * they send (pressure range, tilt, how the button and the eraser end arrive, whether a hovering
 * pen already counts as down), and this is how that is read off a tablet nobody can plug in.
 *
 * Only where [StylusInputHandler] takes the pen's input; a Boox's pen never gets here.
 * Main thread only.
 */
object PenDiagnostics {
    private val log = ShipBook.getLogger("PenInput")

    private val described = HashSet<Int>()
    private var gestures = 0

    // The gesture under way.
    private var samples = 0
    private var downAt = 0L
    private var lastAt = 0L
    private val pressures = ArrayList<Float>()
    private var maxTilt = 0f
    private var minOrientation = 0f
    private var maxOrientation = 0f
    private var minDistance = 0f
    private var maxDistance = 0f
    private var maxHistory = 0
    private var tool = 0
    private var buttons = 0
    private var length = 0f
    private var lastX = 0f
    private var lastY = 0f
    private var skipped: String? = null

    // The pen in the air since the last gesture.
    private var hovers = 0
    private var hoverMinDistance = Float.MAX_VALUE
    private var hoverMaxDistance = 0f
    private var hoverMaxPressure = 0f
    private var lastHoverAt = 0L
    private var hoverBeforeDown = -1L

    /** A hover event of a pen (MainActivity sees them all). */
    fun onHover(event: MotionEvent) {
        if (!isPen(event.getToolType(0))) return
        describe(event.device)
        hovers++
        val distance = event.getAxisValue(MotionEvent.AXIS_DISTANCE)
        hoverMinDistance = minOf(hoverMinDistance, distance)
        hoverMaxDistance = maxOf(hoverMaxDistance, distance)
        hoverMaxPressure = maxOf(hoverMaxPressure, event.pressure)
        lastHoverAt = event.eventTime
    }

    /** A touch event with a pen pointer, before [StylusInputHandler] acts on it. */
    fun onTouch(event: MotionEvent) {
        val index = (0 until event.pointerCount).firstOrNull { isPen(event.getToolType(it)) } ?: return
        if (event.actionMasked == MotionEvent.ACTION_DOWN || event.actionMasked == MotionEvent.ACTION_POINTER_DOWN) {
            if (event.actionIndex != index) return
            describe(event.device)
            samples = 0
            pressures.clear()
            downAt = event.eventTime
            maxTilt = 0f
            minOrientation = Float.MAX_VALUE
            maxOrientation = -Float.MAX_VALUE
            minDistance = Float.MAX_VALUE
            maxDistance = 0f
            maxHistory = 0
            length = 0f
            buttons = 0
            skipped = null
            tool = event.getToolType(index)
            lastX = event.getX(index)
            lastY = event.getY(index)
            hoverBeforeDown = if (lastHoverAt == 0L) -1 else event.eventTime - lastHoverAt
        }
        maxHistory = maxOf(maxHistory, event.historySize)
        buttons = buttons or event.buttonState
        for (h in 0 until event.historySize) {
            sample(
                event.getHistoricalX(index, h), event.getHistoricalY(index, h),
                event.getHistoricalPressure(index, h),
                event.getHistoricalAxisValue(MotionEvent.AXIS_TILT, index, h),
                event.getHistoricalAxisValue(MotionEvent.AXIS_ORIENTATION, index, h),
                event.getHistoricalAxisValue(MotionEvent.AXIS_DISTANCE, index, h),
            )
        }
        sample(
            event.getX(index), event.getY(index), event.getPressure(index),
            event.getAxisValue(MotionEvent.AXIS_TILT, index),
            event.getAxisValue(MotionEvent.AXIS_ORIENTATION, index),
            event.getAxisValue(MotionEvent.AXIS_DISTANCE, index),
        )
        lastAt = event.eventTime
    }

    private fun sample(x: Float, y: Float, pressure: Float, tilt: Float, orientation: Float, distance: Float) {
        samples++
        if (pressures.size < MAX_PRESSURES) pressures.add(pressure)
        maxTilt = maxOf(maxTilt, tilt)
        minOrientation = minOf(minOrientation, orientation)
        maxOrientation = maxOf(maxOrientation, orientation)
        minDistance = minOf(minDistance, distance)
        maxDistance = maxOf(maxDistance, distance)
        length += hypot(x - lastX, y - lastY)
        lastX = x
        lastY = y
    }

    /** The gesture that began is not acted on, because of [why]. */
    fun ignored(why: String) {
        skipped = why
        log.i("pen down ignored: $why")
    }

    /** The gesture ended and was taken as [kind]. */
    fun gesture(kind: String) {
        gestures++
        // Every one at first, then a sample: a page of writing is hundreds of them.
        if (gestures > LOG_ALL && gestures % LOG_EVERY != 0) return
        val ms = lastAt - downAt
        val sorted = pressures.sorted()
        fun f(v: Float) = String.format(Locale.US, "%.3f", v)
        val hz = if (ms > 0) samples * 1000 / ms else 0
        log.i(
            "gesture #$gestures $kind: samples=$samples ms=$ms hz=$hz len=${length.toInt()}px " +
                "tool=${toolName(tool)} buttons=0x${buttons.toString(16)} batched<=$maxHistory " +
                "pressure min=${f(sorted.firstOrNull() ?: 0f)} med=${f(sorted.getOrNull(sorted.size / 2) ?: 0f)} " +
                "max=${f(sorted.lastOrNull() ?: 0f)} first=${pressures.take(4).joinToString("/") { f(it) }} " +
                "last=${pressures.takeLast(4).joinToString("/") { f(it) }} " +
                "tilt<=${f(Math.toDegrees(maxTilt.toDouble()).toFloat())}deg " +
                "orientation=${f(minOrientation)}..${f(maxOrientation)} " +
                "distance=${f(minDistance)}..${f(maxDistance)} " +
                "hover: n=$hovers distance=${if (hovers == 0) "-" else f(hoverMinDistance) + ".." + f(hoverMaxDistance)} " +
                "pressure<=${f(hoverMaxPressure)} last ${hoverBeforeDown}ms before down"
        )
        hovers = 0
        hoverMinDistance = Float.MAX_VALUE
        hoverMaxDistance = 0f
        hoverMaxPressure = 0f
    }

    private fun describe(device: InputDevice?) {
        if (device == null || !described.add(device.id)) return
        fun range(name: String, axis: Int): String {
            val r = device.getMotionRange(axis) ?: return "$name=none"
            return "$name=${r.min}..${r.max} (resolution ${r.resolution}, flat ${r.flat}, fuzz ${r.fuzz})"
        }
        log.i(
            "pen device on ${Build.MANUFACTURER} ${Build.MODEL} (${Build.DEVICE}, Android ${Build.VERSION.RELEASE}, " +
                "${Build.HARDWARE}): \"${device.name}\" vendor=0x${device.vendorId.toString(16)} " +
                "product=0x${device.productId.toString(16)} sources=0x${device.sources.toString(16)} " +
                listOf(
                    range("x", MotionEvent.AXIS_X), range("y", MotionEvent.AXIS_Y),
                    range("pressure", MotionEvent.AXIS_PRESSURE), range("tilt", MotionEvent.AXIS_TILT),
                    range("orientation", MotionEvent.AXIS_ORIENTATION),
                    range("distance", MotionEvent.AXIS_DISTANCE),
                ).joinToString(" ")
        )
    }

    private fun isPen(toolType: Int) =
        toolType == MotionEvent.TOOL_TYPE_STYLUS || toolType == MotionEvent.TOOL_TYPE_ERASER

    private fun toolName(toolType: Int) = when (toolType) {
        MotionEvent.TOOL_TYPE_STYLUS -> "stylus"
        MotionEvent.TOOL_TYPE_ERASER -> "eraser"
        else -> "tool$toolType"
    }

    private const val MAX_PRESSURES = 4000
    private const val LOG_ALL = 300
    private const val LOG_EVERY = 25
}
