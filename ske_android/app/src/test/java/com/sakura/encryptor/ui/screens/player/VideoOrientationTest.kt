package com.sakura.encryptor.ui.screens.player

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * The rule that decides whether the player turns the phone for a video.
 *
 * Getting it wrong is visible from across the room: a landscape film left in
 * portrait is a stamp in the middle of the screen, and a phone-shot clip turned
 * sideways is worse. The rule is pinned here because it is the only part of the
 * behaviour that can be checked without a device.
 */
class VideoOrientationTest {

    @Test
    fun `a film is watched in landscape`() {
        assertEquals(true, landscapeForFrame(1920, 1080))
        assertEquals(true, landscapeForFrame(1280, 720))
    }

    @Test
    fun `a phone-shot clip stays upright`() {
        assertEquals(false, landscapeForFrame(1080, 1920))
        assertEquals(false, landscapeForFrame(720, 1280))
    }

    @Test
    fun `four by three is wide enough to be worth turning for`() {
        assertEquals(true, landscapeForFrame(640, 480))
        assertEquals(true, landscapeForFrame(1440, 1080))
    }

    @Test
    fun `a square frame is left portrait`() {
        // Turning the screen for a square would swap one set of bars for
        // another without making the picture any bigger.
        assertEquals(false, landscapeForFrame(1080, 1080))
    }

    @Test
    fun `an unknown size is not judged`() {
        assertNull(landscapeForFrame(0, 0))
        assertNull(landscapeForFrame(1920, 0))
        assertNull(landscapeForFrame(0, 1080))
    }
}
