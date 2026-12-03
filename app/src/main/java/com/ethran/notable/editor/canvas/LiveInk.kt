package com.ethran.notable.editor.canvas

import android.graphics.BlendMode
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.DashPathEffect
import android.graphics.Paint
import android.view.SurfaceView
import androidx.core.graphics.ColorUtils
import androidx.graphics.lowlatency.CanvasFrontBufferedRenderer
import com.ethran.notable.editor.drawing.pressureStrokeWidth
import com.ethran.notable.editor.utils.ERASER_SWATH_WIDTH
import com.ethran.notable.editor.utils.Eraser
import com.ethran.notable.editor.utils.Pen
import io.shipbook.shipbooksdk.ShipBook
import kotlin.math.hypot

/**
 * How a gesture's live ink looks, in screen pixels. Live ink is what the pen leaves while it is
 * down; the stroke itself is drawn by the page's renderer when the pen lifts, so this only has to
 * be close to it.
 */
data class LiveInkStyle(
    val color: Int,
    val width: Float,
    /** The line's width follows pen pressure. */
    val pressured: Boolean = false,
    /** Dash and gap lengths; null: a solid line. */
    val dash: FloatArray? = null,
) {
    /** The width at [pressure] (0 to 1). */
    fun widthAt(pressure: Float): Float =
        if (pressured) pressureStrokeWidth(width, pressure) else width

    companion object {
        private val PRESSURE_PENS =
            setOf(Pen.FOUNTAIN, Pen.BRUSH, Pen.CALLIGRAPHY, Pen.PENCIL, Pen.CHARCOAL)

        /** A stroke of [pen] in [color], [strokeSize] wide on the page, seen at [zoom]. */
        fun pen(pen: Pen, color: Int, strokeSize: Float, zoom: Float): LiveInkStyle =
            if (pen == Pen.MARKER) {
                // The page draws a highlighter band in a light shade that only darkens what is
                // under it (drawMarkerStroke). A layer over the page cannot do that, so the band
                // is see-through until the pen lifts.
                val shade = ColorUtils.blendARGB(Color.WHITE, color, 0.4f)
                LiveInkStyle(ColorUtils.setAlphaComponent(shade, 150), strokeSize * zoom)
            } else {
                LiveInkStyle(
                    ColorUtils.setAlphaComponent(color, 255),
                    strokeSize * zoom,
                    pressured = pen in PRESSURE_PENS,
                )
            }

        /** The eraser's track: the swath it erases, or the outline of the area for the lasso. */
        fun eraser(eraser: Eraser, zoom: Float): LiveInkStyle = when (eraser) {
            Eraser.PEN -> LiveInkStyle(Color.argb(90, 110, 110, 110), ERASER_SWATH_WIDTH * zoom)
            Eraser.SELECT -> lasso
        }

        /** The outline drawn around what is being selected. */
        val lasso = LiveInkStyle(Color.GRAY, 4f, dash = floatArrayOf(18f, 10f))
    }
}

/**
 * The ink under the pen while it is down, where no firmware draws it: on any tablet that is not a
 * Boox. It is drawn into a front buffer over the canvas (androidx.graphics' low latency renderer),
 * which the display reads while it is written, so a line follows the pen without waiting for a
 * frame.
 *
 * A front buffer can only be added to, so the ink goes in piece by piece ([lineTo]) and is taken
 * off whole ([retire]) once the surface under it shows the finished stroke ([pagePosted]). While
 * the pen is down again by then, the ink of the strokes before stays where it is, over the same
 * ink on the page, until the pen rests.
 *
 * Main thread only, except [pagePosted].
 */
class LiveInk(private val view: SurfaceView) {
    private val log = ShipBook.getLogger("LiveInk")

    private class Piece(
        val x0: Float, val y0: Float, val x1: Float, val y1: Float,
        val width: Float, val style: LiveInkStyle,
        /** How far into the line this piece starts, so dashes carry on from piece to piece. */
        val at: Float,
    )

    private val callback = object : CanvasFrontBufferedRenderer.Callback<Piece> {
        // Used on the renderer's thread only.
        private val paint = Paint().apply {
            style = Paint.Style.STROKE
            strokeJoin = Paint.Join.ROUND
            isAntiAlias = true
            // Pieces overlap at their round ends: replacing what is there, not adding to it,
            // keeps a see-through line even.
            blendMode = BlendMode.SRC
        }

        override fun onDrawFrontBufferedLayer(
            canvas: Canvas, bufferWidth: Int, bufferHeight: Int, param: Piece
        ) {
            paint.color = param.style.color
            paint.strokeWidth = param.width
            val dash = param.style.dash
            paint.strokeCap = if (dash == null) Paint.Cap.ROUND else Paint.Cap.BUTT
            paint.pathEffect = dash?.let { DashPathEffect(it, param.at) }
            canvas.drawLine(param.x0, param.y0, param.x1, param.y1, paint)
        }

        // The other layer stays empty: the finished stroke is the page's to draw.
        override fun onDrawMultiBufferedLayer(
            canvas: Canvas, bufferWidth: Int, bufferHeight: Int, params: Collection<Piece>
        ) = Unit
    }

    private var renderer: CanvasFrontBufferedRenderer<Piece>? =
        CanvasFrontBufferedRenderer(view, callback)

    private var style = LiveInkStyle.lasso
    private var lastX = 0f
    private var lastY = 0f
    private var lastPressure = 0f
    private var length = 0f
    private var penDown = false

    /** The front buffer holds ink of a gesture that ended. */
    private var stale = false

    private val retire = Runnable { retire() }

    /** The pen went down at ([x], [y]): a line in [style] begins. */
    fun begin(style: LiveInkStyle, x: Float, y: Float, pressure: Float) {
        view.removeCallbacks(retire)
        this.style = style
        penDown = true
        lastX = x
        lastY = y
        lastPressure = pressure
        length = 0f
        // A dot, so a tap shows at once.
        if (style.dash == null) piece(x, y, pressure)
    }

    /** The pen moved to ([x], [y]). */
    fun lineTo(x: Float, y: Float, pressure: Float) {
        if (!penDown) return
        piece(x, y, pressure)
    }

    private fun piece(x: Float, y: Float, pressure: Float) {
        val width = style.widthAt((lastPressure + pressure) / 2)
        renderer?.renderFrontBufferedLayer(Piece(lastX, lastY, x, y, width, style, length))
        length += hypot(x - lastX, y - lastY)
        lastX = x
        lastY = y
        lastPressure = pressure
    }

    /**
     * The pen lifted. The ink stays until the page under it is on the surface ([pagePosted]), or
     * [LINGER_MS] at the longest: a gesture that changed nothing posts nothing.
     */
    fun end() {
        if (!penDown) return
        penDown = false
        stale = true
        view.removeCallbacks(retire)
        view.postDelayed(retire, LINGER_MS)
    }

    /**
     * The surface took the page bitmap: what a finished gesture left there is on it. The live ink
     * goes a little later, once that frame is on the display. Any thread.
     */
    fun pagePosted() {
        view.post {
            if (!stale || penDown) return@post
            view.removeCallbacks(retire)
            view.postDelayed(retire, HANDOVER_MS)
        }
    }

    private fun retire() {
        // Under a pen that is down again, the buffer holds that gesture's ink too.
        if (penDown || !stale) return
        stale = false
        renderer?.cancel()
    }

    fun release() {
        view.removeCallbacks(retire)
        renderer?.release(true)
        renderer = null
        log.d("released")
    }

    private companion object {
        /** From posting the page to taking the live ink off it: the frames the post needs to show. */
        const val HANDOVER_MS = 50L
        const val LINGER_MS = 400L
    }
}
