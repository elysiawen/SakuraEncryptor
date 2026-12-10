package com.sakura.encryptor.core.vr

import kotlin.random.Random
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * The picture-based stereo guess, with the thresholds pinned.
 *
 * Ported from the desktop `scripts/verify-stereo.mjs`: a stereo pair with a few
 * levels of parallax has to be recognised, an ordinary scene compared with
 * itself shifted must not be, and a dark frame has to answer "no idea" rather
 * than pick one at random.
 */
class StereoGuessTest {

    private val width = 96
    private val height = 54

    /** A frame of noise, so the "same scene" comparisons have something to bite. */
    private fun noise(seed: Int = 1): ByteArray {
        val random = Random(seed)
        val data = ByteArray(width * height * 4)
        for (pixel in 0 until width * height) {
            val value = (40 + random.nextInt(180)).toByte()
            data[pixel * 4] = value
            data[pixel * 4 + 1] = value
            data[pixel * 4 + 2] = value
            data[pixel * 4 + 3] = 255.toByte()
        }
        return data
    }

    private fun sideBySide(delta: Int = 4): ByteArray {
        val data = noise()
        for (y in 0 until height) {
            for (x in 0 until width / 2) {
                val from = (y * width + x) * 4
                val to = (y * width + x + width / 2) * 4
                for (channel in 0 until 3) {
                    data[to + channel] = (data[from + channel] + delta).toByte()
                }
            }
        }
        return data
    }

    private fun topBottom(delta: Int = 4): ByteArray {
        val data = noise()
        for (y in 0 until height / 2) {
            for (x in 0 until width) {
                val from = (y * width + x) * 4
                val to = ((y + height / 2) * width + x) * 4
                for (channel in 0 until 3) {
                    data[to + channel] = (data[from + channel] + delta).toByte()
                }
            }
        }
        return data
    }

    @Test
    fun `recognises a side-by-side pair with parallax`() {
        assertEquals(VrLayout.SIDE_BY_SIDE, StereoGuess.guess(sideBySide(), width, height))
    }

    @Test
    fun `recognises a top-bottom pair`() {
        assertEquals(VrLayout.TOP_BOTTOM, StereoGuess.guess(topBottom(), width, height))
    }

    @Test
    fun `does not see a stereo pair in an ordinary scene`() {
        assertEquals(VrLayout.MONO, StereoGuess.guess(noise(), width, height))
    }

    @Test
    fun `a flat frame answers no idea instead of guessing`() {
        val flat = ByteArray(width * height * 4) { 12 }
        for (index in 3 until flat.size step 4) flat[index] = 255.toByte()
        assertEquals(VrLayout.MONO, StereoGuess.guess(flat, width, height))
    }

    @Test
    fun `a buffer that is too short answers no idea instead of reading past it`() {
        assertEquals(VrLayout.MONO, StereoGuess.guess(ByteArray(16), width, height))
        assertEquals(VrLayout.MONO, StereoGuess.guess(ByteArray(0), 4, 4))
    }
}
