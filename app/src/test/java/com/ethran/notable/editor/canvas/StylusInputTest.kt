package com.ethran.notable.editor.canvas

import org.junit.Assert.assertEquals
import org.junit.Test
import kotlin.math.PI

class StylusInputTest {
    private val quarter = (PI / 4).toFloat()
    private val half = (PI / 2).toFloat()

    @Test
    fun `an upright pen has no tilt, whatever direction it reports`() {
        assertEquals(0 to 0, tiltXY(0f, 0f))
        assertEquals(0 to 0, tiltXY(0f, 2.5f))
    }

    @Test
    fun `a lean is split along the screen's axes`() {
        assertEquals(0 to 45, tiltXY(quarter, 0f))
        assertEquals(-45 to 0, tiltXY(quarter, half))
        assertEquals(45 to 0, tiltXY(quarter, -half))
        assertEquals(0 to -45, tiltXY(quarter, PI.toFloat()))
    }

    @Test
    fun `a lean between the axes shows on both, in the stored range`() {
        val (x, y) = tiltXY(1.2f, -quarter)
        assertEquals(x, y)
        assert(x in 1..90) { "tilt $x" }
    }

    @Test
    fun `live ink is as wide as the stroke, and follows pressure only for a pressure pen`() {
        val plain = LiveInkStyle(color = 0, width = 10f)
        assertEquals(10f, plain.widthAt(0f), 0f)
        assertEquals(10f, plain.widthAt(1f), 0f)

        val pressured = LiveInkStyle(color = 0, width = 10f, pressured = true)
        assertEquals(3.5f, pressured.widthAt(0f), 1e-4f)
        assertEquals(12.5f, pressured.widthAt(1f), 1e-4f)
        // A pen may report more than its calibrated range.
        assertEquals(12.5f, pressured.widthAt(1.4f), 1e-4f)
    }
}
