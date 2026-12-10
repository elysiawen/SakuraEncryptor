package com.sakura.encryptor.core.media

import android.content.Context
import android.media.MediaExtractor
import android.media.MediaFormat
import android.net.Uri
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * The transcode path, on a device.
 *
 * This cannot be a JVM test: the whole job is done by the platform's decoders,
 * encoders and MP4 muxer, and none of them exist outside Android. What the JVM
 * tests cover is the plan — which streams to copy — because that is where the
 * rules live. What is left for here is whether the plan actually produces a file
 * the browser can play.
 *
 * The three fixtures are the three cases the plan distinguishes:
 *
 *  - `sparse.mkv` — Matroska, H.264, a 8 s keyframe interval. The container is
 *    wrong *and* the GOP is sparse, so the video has to be re-encoded.
 *  - `fast.mp4` — MP4, H.264, a 1 s GOP. Nothing wrong; a re-mux is enough.
 *  - `frag.mp4` — fragmented MP4 with a good GOP. Only the layout is wrong, so
 *    every frame can be copied.
 */
@RunWith(AndroidJUnit4::class)
class VideoTranscoderTest {

    private val context: Context get() = InstrumentationRegistry.getInstrumentation().targetContext

    private fun asset(name: String): File {
        val target = File(context.cacheDir, "fixture_$name")
        if (!target.exists() || target.length() == 0L) {
            InstrumentationRegistry.getInstrumentation().context.assets.open(name).use { input ->
                target.outputStream().use { out -> input.copyTo(out) }
            }
        }
        return target
    }

    private fun verdictOf(file: File): Streamability.Verdict =
        Streamability.inspect(context, Uri.fromFile(file), file.name)

    /**
     * A sparse-GOP MKV comes out as a streamable MP4.
     *
     * This is the case the feature exists for: the file plays in every desktop
     * player and fails in the browser, and the fix has to change the frames
     * themselves because copying them would carry the sparse GOP across.
     */
    @Test
    fun sparseGopMkvBecomesStreamableMp4() = runBlocking {
        val source = asset("sparse.mkv")
        val verdict = verdictOf(source)

        // The probe has to see the problem before the transcoder can be asked to
        // fix it. An 8 s interval must be measured, not assumed.
        assertEquals(Streamability.Reason.CONTAINER, verdict.reason)
        assertTrue("the GOP should have been measured", verdict.gopKnown)
        assertTrue(
            "expected a sparse GOP, measured ${verdict.gopSec}s",
            verdict.gopSec > Streamability.MAX_SEEK_GOP_SEC,
        )

        val plan = TranscodePlan.of(verdict)
        assertFalse("a sparse GOP must force a video re-encode", plan.copyVideo)

        val output = VideoTranscoder(context).transcode(source, verdict)
        try {
            assertTrue("the output is empty", output.length() > 0)
            assertTrue("the source was overwritten", source.exists() && source.length() > 0)

            // The index has to come before the media data, or playback cannot
            // start until the tail is fetched — the `+faststart` of this stack.
            assertTrue("the output is not faststart", isFaststart(output))
            assertFalse("the output is still fragmented", isFragmented(output))

            val after = verdictOf(output)
            assertEquals(Streamability.Reason.OK, after.reason)
            assertTrue("the output should be streamable", after.streamable)
            assertEquals("video/avc", after.videoMime)
            assertEquals("audio/mp4a-latm", after.audioMime)
            assertTrue(
                "the re-encode must produce a dense GOP, measured ${after.gopSec}s",
                !after.gopKnown || after.gopSec <= Streamability.MAX_SEEK_GOP_SEC,
            )
        } finally {
            output.delete()
        }
    }

    /**
     * A fragmented MP4 is unfragmented by copying, not re-encoding.
     *
     * The media inside is already fine; only the layout is wrong. Re-encoding
     * here would cost minutes and quality for a job that is a re-mux, which is
     * the difference between a two-second wait and a twenty-minute one.
     */
    @Test
    fun fragmentedMp4IsUnfragmentedByCopying() = runBlocking {
        val source = asset("frag.mp4")
        val verdict = verdictOf(source)

        assertEquals(Streamability.Reason.FRAGMENTED, verdict.reason)
        assertTrue("the moof walk missed the fragmentation", verdict.fragmented)

        val plan = TranscodePlan.of(verdict)
        assertTrue("a good GOP should be copied", plan.copyVideo)
        assertTrue("a good audio codec should be copied", plan.copyAudio)

        val output = VideoTranscoder(context).transcode(source, verdict)
        try {
            assertFalse("the output is still fragmented", isFragmented(output))
            assertTrue("the output is not faststart", isFaststart(output))

            val after = verdictOf(output)
            assertEquals(Streamability.Reason.OK, after.reason)
            assertEquals("video/avc", after.videoMime)
        } finally {
            output.delete()
        }
    }

    /**
     * A file that needs nothing still comes out intact.
     *
     * Worth pinning because the copy path is the one that runs in a second and
     * therefore the one nobody looks at: a broken re-mux that drops the audio or
     * truncates the tail would pass every other test here.
     */
    @Test
    fun cleanMp4SurvivesTheRemux() = runBlocking {
        val source = asset("fast.mp4")
        val verdict = verdictOf(source)

        assertEquals(Streamability.Reason.OK, verdict.reason)
        assertTrue(verdict.streamable)

        val output = VideoTranscoder(context).transcode(source, verdict)
        try {
            assertTrue("the output is not faststart", isFaststart(output))
            val after = verdictOf(output)
            assertEquals(Streamability.Reason.OK, after.reason)
            assertEquals("the audio track was lost", "audio/mp4a-latm", after.audioMime)
            assertTrue("the duration shrank", after.durationSec >= verdict.durationSec - 0.5)
        } finally {
            output.delete()
        }
    }

    /**
     * A re-encode of a perfectly good MP4, to separate two failures.
     *
     * The sparse-GOP test above exercises both a container change and a video
     * re-encode at once, so a failure there does not say which half broke. This
     * one takes a file that is already fine and asks for a re-encode anyway:
     * the same code path, with nothing else in the way.
     */
    @Test
    fun reencodingACleanMp4AlsoWorks() = runBlocking {
        val source = asset("fast.mp4")
        val real = verdictOf(source)

        // Pretend the probe saw a sparse GOP, which is the one thing that makes
        // the plan re-encode a file whose codecs are all fine.
        val forced = real.copy(gopSec = 8.0, gopKnown = true)
        assertFalse(TranscodePlan.of(forced).copyVideo)

        val output = VideoTranscoder(context).transcode(source, forced)
        try {
            assertTrue("the output is empty", output.length() > 0)
            val after = verdictOf(output)
            assertEquals(Streamability.Reason.OK, after.reason)
            assertEquals("video/avc", after.videoMime)
            assertTrue(
                "the re-encode must produce a dense GOP, measured ${after.gopSec}s",
                !after.gopKnown || after.gopSec <= Streamability.MAX_SEEK_GOP_SEC,
            )
        } finally {
            output.delete()
        }
    }

    // ── Layout checks ───────────────────────────────────────────
    //
    // Read the atom chain directly rather than trusting the verdict, so a bug in
    // the probe cannot hide a bug in the muxer.

    private fun atoms(file: File): List<String> {
        val types = ArrayList<String>()
        file.inputStream().use { input ->
            val header = ByteArray(8)
            var offset = 0L
            while (offset + 8 <= file.length()) {
                if (input.read(header) != 8) break
                var size = 0L
                for (index in 0 until 4) size = (size shl 8) or (header[index].toLong() and 0xff)
                val type = String(header, 4, 4, Charsets.ISO_8859_1)
                if (type.any { it.code < 0x20 || it.code > 0x7e }) break
                types += type
                if (type == "moof") break

                // Header width, which decides how much body is left to skip. A
                // 64-bit box (`size32 == 1`) has eight more bytes of size, so
                // its body is eight bytes shorter — skipping `size - 8` there
                // walks past the next box and reports a truncated atom list.
                var headerSize = 8L
                if (size == 1L) {
                    val large = ByteArray(8)
                    if (input.read(large) != 8) break
                    size = 0
                    for (index in 0 until 8) size = (size shl 8) or (large[index].toLong() and 0xff)
                    headerSize = 16
                } else if (size == 0L) {
                    break
                }
                if (size < headerSize) break
                offset += size
                if (input.skip(size - headerSize) < size - headerSize) break
            }
        }
        return types
    }

    private fun isFragmented(file: File): Boolean = atoms(file).contains("moof")

    private fun isFaststart(file: File): Boolean {
        val types = atoms(file)
        val moov = types.indexOf("moov")
        val mdat = types.indexOf("mdat")
        assertNotNull("no moov in the output", moov.takeIf { it >= 0 })
        assertNotNull("no mdat in the output", mdat.takeIf { it >= 0 })
        return moov in 0..<mdat
    }

    /** Track MIME and keyframe interval, straight from the platform demuxer. */
    private fun tracks(file: File): Pair<String, String> {
        val extractor = MediaExtractor()
        try {
            extractor.setDataSource(file.absolutePath)
            var video = ""
            var audio = ""
            for (index in 0 until extractor.trackCount) {
                val mime = extractor.getTrackFormat(index).getString(MediaFormat.KEY_MIME).orEmpty()
                if (mime.startsWith("video/")) video = mime
                if (mime.startsWith("audio/")) audio = mime
            }
            return video to audio
        } finally {
            extractor.release()
        }
    }
}
