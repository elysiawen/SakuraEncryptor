package com.sakura.encryptor.core.vr

import kotlin.math.abs

/**
 * Guessing a frame's stereo layout from the picture instead of from metadata.
 *
 * Ported from the desktop `renderer/utils/stereo.js`, including the thresholds,
 * because a file the desktop classifies as side-by-side has to open the same way
 * on a phone.
 *
 * Plenty of VR180 recordings ship with no spherical metadata at all — no `sv3d`
 * box, no XMP — because they were stitched by a tool that never wrote any. The
 * only evidence left is the picture itself: the frame holds the same scene twice,
 * side by side (or top and bottom), differing by the few grey levels of parallax
 * between two lenses.
 *
 * The tests are deliberately conservative: a black or nearly uniform frame is
 * "identical" under every comparison, so a measurement is only trusted when the
 * frame has contrast; and a half-pair has to be clearly more alike than the other
 * axis before it is called.
 */
object StereoGuess {

    /** Below this mean difference, two halves are the same picture with parallax. */
    const val SAME = 12f

    /** Above this, they are plainly different parts of a scene. */
    const val DIFFERENT = 18f

    /** A frame flatter than this cannot tell the tests apart. */
    const val MIN_CONTRAST = 6f

    /**
     * @param rgba row-major RGBA pixels, as `Bitmap.getPixels` or `glReadPixels`
     *   produce them
     * @return the layout, or [VrLayout.MONO] when the picture does not say
     */
    fun guess(rgba: ByteArray, width: Int, height: Int): VrLayout {
        if (width < 8 || height < 8) return VrLayout.MONO
        if (rgba.size < width * height * 4) return VrLayout.MONO
        if (contrast(rgba, width, height) < MIN_CONTRAST) return VrLayout.MONO

        val sideBySide = shiftedDifference(rgba, width, height, width / 2, 0)
        val topBottom = shiftedDifference(rgba, width, height, 0, height / 2)

        if (sideBySide < SAME && topBottom > DIFFERENT) return VrLayout.SIDE_BY_SIDE
        if (topBottom < SAME && sideBySide > DIFFERENT) return VrLayout.TOP_BOTTOM
        return VrLayout.MONO
    }

    private fun sample(rgba: ByteArray, width: Int, x: Int, y: Int): Int {
        val index = (y * width + x) * 4
        return rgba[index].toInt() and 0xFF
    }

    /**
     * Mean absolute difference between the frame and itself shifted by
     * ([shiftX], [shiftY]) pixels, over the overlapping area, in grey levels.
     *
     * Only the green channel is read: it carries most of the luminance, and one
     * byte per pixel is enough for a "same scene or not" question.
     */
    private fun shiftedDifference(
        rgba: ByteArray,
        width: Int,
        height: Int,
        shiftX: Int,
        shiftY: Int,
    ): Float {
        var sum = 0L
        var samples = 0L
        var y = 0
        while (y + shiftY < height) {
            var x = 0
            while (x + shiftX < width) {
                val a = (y * width + x) * 4
                val b = ((y + shiftY) * width + (x + shiftX)) * 4
                sum += abs((rgba[a + 1].toInt() and 0xFF) - (rgba[b + 1].toInt() and 0xFF)).toLong()
                samples += 1
                x += 2
            }
            y += 2
        }
        return if (samples == 0L) 0f else sum.toFloat() / samples
    }

    /** Mean absolute deviation from the frame's own mean, in grey levels. */
    private fun contrast(rgba: ByteArray, width: Int, height: Int): Float {
        val pixels = width * height
        var sum = 0L
        for (index in 0 until pixels) sum += sample(rgba, width, index % width, index / width)
        val mean = sum.toFloat() / pixels

        var spread = 0f
        for (index in 0 until pixels) {
            spread += abs(sample(rgba, width, index % width, index / width) - mean)
        }
        return spread / pixels
    }
}
