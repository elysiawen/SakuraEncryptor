package com.sakura.encryptor.core.media

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The container half of the streamability rules.
 *
 * The codec half needs a real `MediaExtractor`, which is Android framework code
 * and does not exist on the JVM — that part is exercised on a device. What is
 * testable here is the part that decides before any file is opened, and that is
 * also the part most likely to drift from the desktop client.
 */
class StreamabilityTest {

    /**
     * The extension decides, because `MediaExtractor` reports `video/x-matroska`
     * for both MKV and WebM and the web player plays one but not the other.
     */
    @Test
    fun `mkv is rejected by extension`() {
        val verdict = Streamability.inspectForTest("movie.mkv")
        assertFalse(verdict.streamable)
        assertEquals(Streamability.Reason.CONTAINER, verdict.reason)
        assertEquals("mkv", verdict.container)
    }

    @Test
    fun `transport stream and avi are rejected`() {
        listOf("clip.ts", "clip.m2ts", "clip.avi", "clip.wmv", "clip.flv").forEach { name ->
            val verdict = Streamability.inspectForTest(name)
            assertFalse("$name should be rejected", verdict.streamable)
            assertEquals(Streamability.Reason.CONTAINER, verdict.reason)
        }
    }

    @Test
    fun `mp4 and webm pass the container check`() {
        // They still need a probe; the container alone does not disqualify them.
        listOf("movie.mp4", "movie.m4v", "movie.mov", "movie.webm").forEach { name ->
            val verdict = Streamability.inspectForTest(name)
            assertTrue("$name should pass the container check", verdict.streamable)
        }
    }

    @Test
    fun `unknown extensions are left alone`() {
        // Silence beats a false alarm: the caller only asks about videos, and an
        // extension nobody recognises is not evidence of anything.
        val verdict = Streamability.inspectForTest("notes.txt")
        assertTrue(verdict.streamable)
        assertEquals(Streamability.Reason.OK, verdict.reason)
    }

    @Test
    fun `only video extensions count as video`() {
        assertTrue(Streamability.isVideoFile("a.mp4"))
        assertTrue(Streamability.isVideoFile("a.MKV"))
        assertTrue(Streamability.isVideoFile("a.webm"))
        assertFalse(Streamability.isVideoFile("a.jpg"))
        assertFalse(Streamability.isVideoFile("a.mp3"))
        assertFalse(Streamability.isVideoFile("a.zip"))
        assertFalse(Streamability.isVideoFile("noext"))
    }

    /**
     * The codec sets must match the desktop client, or a file the phone calls
     * fine would fail in the browser after upload.
     */
    @Test
    fun `codec sets match the desktop client`() {
        assertTrue(Streamability.mp4VideoForTest.containsAll(listOf("h264", "hevc", "av01", "vp9")))
        assertTrue(Streamability.mp4AudioForTest.containsAll(listOf("aac", "mp3", "opus")))
        assertTrue(Streamability.webmVideoForTest.containsAll(listOf("vp8", "vp9", "av01")))
        assertTrue(Streamability.webmAudioForTest.containsAll(listOf("opus", "vorbis")))

        // The ones Chromium refuses, in every container.
        listOf("ac3", "eac3", "mpeg2", "mpeg4").forEach { codec ->
            assertFalse(
                "$codec must not be accepted in MP4",
                Streamability.mp4AudioForTest.contains(codec) || Streamability.mp4VideoForTest.contains(codec),
            )
        }
    }
}
