package com.sakura.encryptor.ui.screens.encrypt

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Who gets a custom cover.
 *
 * The rule used to be `isVideo && !flagged && !scanning`, and `flagged` was the
 * bug: a flagged file is one the probe says needs re-encoding, which is exactly
 * the file whose sampled first frame the user is most likely unhappy with. The
 * control was hidden on the one row that needed it, and only there.
 *
 * The desktop client has no such exclusion — `jobs.js` attaches a `coverPath` to
 * any job — so the phone was also the odd one out.
 */
class StagedCoverTest {

    private fun coverable(name: String, scanning: Boolean = false) =
        EncryptViewModel.Staged.canCarryCover(name, scanning)

    @Test
    fun `a plain video can carry a cover`() {
        assertTrue(coverable("holiday.mp4"))
    }

    @Test
    fun `a video being transcoded can carry a cover`() {
        // The regression. `flagged` is not consulted any more, so a video that
        // needs converting keeps the control — and it is the row that needs it
        // most, because the frame the transcoder would sample is the one the user
        // just decided they did not want.
        for (name in listOf("recording.mkv", "capture.ts", "clip.avi", "show.wmv")) {
            assertTrue("$name should offer a cover", coverable(name))
        }
    }

    @Test
    fun `an image does not carry a cover`() {
        // It already has its own face; a second one would only ever be a way to
        // make the container lie about its contents.
        assertFalse(coverable("photo.jpg"))
        assertFalse(coverable("scan.png"))
    }

    @Test
    fun `a non-media file does not carry a cover`() {
        assertFalse(coverable("notes.txt"))
        assertFalse(coverable("archive.zip"))
    }

    @Test
    fun `a row still being probed does not offer a cover`() {
        // The verdict is not known yet, so the row is not yet a row: offering the
        // control mid-scan would let a cover be attached to a file that turns out
        // not to be a video at all.
        assertFalse(coverable("holiday.mp4", scanning = true))
    }

    @Test
    fun `every video extension the probe recognises is coverable`() {
        // Kept in step with `Streamability.isVideoFile` on purpose: the two
        // disagreeing is how a file gets a transcode switch but no cover.
        val videos = listOf("a.mp4", "a.m4v", "a.mov", "a.mkv", "a.webm", "a.ts", "a.avi")
        for (name in videos) {
            assertTrue(name, coverable(name))
        }
    }
}
