package com.ethran.notable.editor.drawing

import android.graphics.Canvas
import android.graphics.Paint
import com.ethran.notable.data.db.StrokePoint

/**
 * How wide a pressure pen's line of [strokeSize] is at [pressure] (0 to 1): the estimate the web
 * reader draws these pens with (web/reader/src/geometry.ts, strokeStyle), used where the Onyx
 * pens themselves do not draw: for the live ink of a tablet that is not a Boox, and for
 * [drawPressureStroke].
 */
fun pressureStrokeWidth(strokeSize: Float, pressure: Float?): Float =
    if (pressure == null) strokeSize else strokeSize * (0.35f + 0.9f * pressure.coerceIn(0f, 1f))

/**
 * A pressure pen's stroke without the Onyx pen library: each piece as wide as the mean pressure
 * of its ends ([pressureStrokeWidth]), round ends hiding the seams. What a fountain pen, brush,
 * charcoal or calligraphy stroke is drawn as on a device where that library does not load.
 */
fun drawPressureStroke(
    canvas: Canvas, paint: Paint, strokeSize: Float, points: List<StrokePoint>
) {
    if (points.isEmpty()) return
    val copyPaint = Paint(paint).apply {
        this.style = Paint.Style.STROKE
        this.strokeCap = Paint.Cap.ROUND
        this.strokeJoin = Paint.Join.ROUND
        this.isAntiAlias = true
    }
    var from = points[0]
    for (to in points) {
        val pressure = if (from.pressure == null || to.pressure == null) null else (from.pressure + to.pressure) / 2
        copyPaint.strokeWidth = pressureStrokeWidth(strokeSize, pressure)
        canvas.drawLine(from.x, from.y, to.x, to.y, copyPaint)
        from = to
    }
}
