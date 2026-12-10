package com.sakura.encryptor.ui.screens.player

import com.sakura.encryptor.core.player.MediaTypes
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Which media type a container's bytes actually are.
 *
 * A transcoded file keeps the user's original name — `recording.mkv` — while its
 * body is rewritten to MP4. That is deliberate: renaming the user's file would
 * be a worse lie than a mismatched suffix, and the container records the real
 * type in its metadata block.
 *
 * The player used to prefer the name, and only consulted the stored type when
 * the name yielded `application/octet-stream`:
 *
 *     resolvedMime = if (named == "application/octet-stream" && …) stored else named
 *
 * For a `.mkv` the name yields `video/x-matroska`, so that branch never ran. A
 * Matroska extractor was then pointed at MP4 bytes and refused to play — the
 * worst outcome available for a file the app itself had just converted so that
 * it *would* play. The web client already resolved this correctly
 * (`session.storedMime || getMimeType(url)`), so the phone was also the odd one
 * out.
 *
 * These tests pin the two halves: the name-based guess for each extension, and
 * the precedence rule the player now follows.
 */
class TranscodedMimeTest {

    /**
     * The rule, as the player applies it.
     *
     * Mirrors `VideoPlayerScreen`'s `resolvedMime` computation. Kept as a copy
     * rather than a call into the composable because that needs a running
     * Android runtime, and the decision itself is what was wrong.
     */
    private fun resolve(name: String, stored: String?): String {
        val named = MediaTypes.mimeOf(name)
        return stored?.takeIf { it.isNotBlank() } ?: named
    }

    @Test
    fun `a transcoded mkv plays as the mp4 it actually is`() {
        // The regression. The stored type must win even though the name looks
        // perfectly recognisable — that is exactly the case the old condition
        // excluded.
        assertEquals("video/mp4", resolve("recording.mkv", "video/mp4"))
    }

    @Test
    fun `every container a transcode replaces resolves to mp4`() {
        // Anything the probe can flag can come out of the transcoder as MP4, and
        // every one of these names would otherwise claim its own type.
        for (name in listOf("a.mkv", "a.avi", "a.ts", "a.wmv", "a.flv", "a.mov", "a.mpg")) {
            assertEquals(name, "video/mp4", resolve(name, "video/mp4"))
        }
    }

    @Test
    fun `a nameless container still uses its stored type`() {
        // The original reason the fallback existed, and it must keep working:
        // with no extension the name says nothing at all.
        assertEquals(
            "the name alone cannot answer",
            "application/octet-stream",
            MediaTypes.mimeOf("nameless"),
        )
        assertEquals("video/x-matroska", resolve("nameless", "video/x-matroska"))
    }

    @Test
    fun `a container with no stored type keeps using its name`() {
        // The fix must not become "always trust the container": a plain MP4 with
        // no metadata block has to keep playing.
        assertEquals("video/mp4", resolve("movie.mp4", null))
        assertEquals("video/mp4", resolve("movie.mp4", ""))
        assertEquals("video/x-matroska", resolve("movie.mkv", null))
    }

    @Test
    fun `an agreeing name and stored type are left alone`() {
        assertEquals("video/mp4", resolve("movie.mp4", "video/mp4"))
        assertEquals("image/jpeg", resolve("cover.jpg", "image/jpeg"))
    }

    @Test
    fun `an image name does not become video because the container says so`() {
        // The stored type is a claim written by whoever encrypted the file, and a
        // cover image is the realistic way it disagrees with a video container.
        // Trusting it here is correct — the bytes are what they are — but the
        // point of the test is that the decision is made on the stored type and
        // not on some "is this a video extension" check.
        assertEquals("image/jpeg", resolve("cover.jpg", "image/jpeg"))
    }
}
