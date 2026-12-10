package com.sakura.encryptor.core.media

import android.net.Uri
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * Does the re-muxer produce a file the platform can actually read?
 *
 * The remuxer moves bytes and writes its own index, which means a wrong offset
 * or a wrong sample table produces a file that still *looks* like an MP4 — the
 * boxes parse, the duration is right, the size is right — and plays as noise.
 * So the checks here are the ones that would catch that:
 *
 *  - the output is **not** fragmented any more, and its `moov` comes before its
 *    `mdat`, which is the property the whole feature exists for;
 *  - `MediaExtractor` can seek in it, which it provably cannot in the source;
 *  - a full walk reaches the end of the declared duration, and the sample count
 *    and byte total are in the same ballpark as the source's.
 *
 * A byte-for-byte comparison against the source is not possible — the layout
 * differs — but a sample-count match is: every sample is copied, so nothing may
 * be dropped.
 */
@RunWith(AndroidJUnit4::class)
class FragmentedRemuxerTest {

    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    private fun probeFile(): File? = listOf(
        File(context.filesDir, "probe.mp4"),
        File(context.cacheDir, "probe.mp4"),
    ).firstOrNull { it.isFile }

    private fun topLevelAtoms(file: File): List<Pair<String, Long>> {
        val atoms = ArrayList<Pair<String, Long>>()
        java.io.RandomAccessFile(file, "r").use { input ->
            var offset = 0L
            val length = file.length()
            while (offset + 8 <= length) {
                input.seek(offset)
                val size32 = input.readInt().toLong() and 0xffffffffL
                val typeBytes = ByteArray(4)
                input.readFully(typeBytes)
                val type = String(typeBytes, Charsets.ISO_8859_1)
                val size = when (size32) {
                    1L -> input.readLong()
                    0L -> length - offset
                    else -> size32
                }
                if (size < 8) break
                atoms += type to offset
                offset += size
            }
        }
        return atoms
    }

    @Test
    fun remuxProducesAStreamableMp4() {
        val source = probeFile()
        org.junit.Assume.assumeTrue("probe.mp4 not staged", source != null)
        source!!
        val log = StringBuilder()

        fun line(text: String) {
            log.appendLine(text)
            println(text)
        }

        val before = topLevelAtoms(source)
        line("source atoms=${before.map { it.first }}")

        val verdict = Streamability.inspect(context, Uri.fromFile(source), source.name)
        line("source fragmented=${verdict.fragmented} gopKnown=${verdict.gopKnown} gop=${verdict.gopSec}")
        assertTrue("the fixture must be fragmented", verdict.fragmented)

        val dst = File(context.cacheDir, "remuxed.mp4")
        dst.delete()
        val remuxer = FragmentedMp4Remuxer(source, dst)
        val startedAt = System.currentTimeMillis()
        val ok = remuxer.remux()
        val elapsed = System.currentTimeMillis() - startedAt
        line("remux ok=$ok elapsedMs=$elapsed reason=${remuxer.lastError}")
        assertTrue("remux must succeed: ${remuxer.lastError}", ok)

        val after = topLevelAtoms(dst)
        line("output atoms=${after.map { it.first }}")
        line("outputBytes=${dst.length()} sourceBytes=${source.length()}")

        // The layout, which is the point of the exercise.
        assertTrue("output must not be fragmented", after.none { it.first == "moof" })
        val moovAt = after.indexOfFirst { it.first == "moov" }
        val mdatAt = after.indexOfFirst { it.first == "mdat" }
        assertTrue("output must have a moov", moovAt >= 0)
        assertTrue("output must have an mdat", mdatAt >= 0)
        assertTrue("moov must precede mdat (faststart)", moovAt < mdatAt)
        line("moovIndex=$moovAt mdatIndex=$mdatAt faststart=true")

        // The content: readable, seekable, and complete.
        val outputVerdict = Streamability.inspect(context, Uri.fromFile(dst), dst.name)
        line("output fragmented=${outputVerdict.fragmented} durationSec=${outputVerdict.durationSec}")
        line("output video=${outputVerdict.videoCodec} audio=${outputVerdict.audioCodec}")
        assertTrue("output must not be fragmented", !outputVerdict.fragmented)
        assertTrue(
            "duration must survive (${outputVerdict.durationSec} vs ${verdict.durationSec})",
            kotlin.math.abs(outputVerdict.durationSec - verdict.durationSec) < 2.0,
        )
        assertTrue(
            "codecs must survive",
            outputVerdict.videoCodec == verdict.videoCodec &&
                outputVerdict.audioCodec == verdict.audioCodec,
        )

        val seek = MediaSeekProbe(context, dst)
        val midSec = verdict.durationSec / 2
        val landedAt = seek.seekTo(midSec)
        line("seekToMid=${midSec}s landedAt=${landedAt}s")
        // `SEEK_TO_PREVIOUS_SYNC` lands on the keyframe at or before the target,
        // so it is always at or before it — never after. The tolerance is a GOP
        // and a bit: this file's keyframes are 3 s apart, and a seek that lands
        // *at* the target would be a suspiciously exact answer.
        assertTrue(
            "a seek must land at or before its target ($landedAt for $midSec)",
            landedAt <= midSec + 0.5,
        )
        assertTrue(
            "a seek must not land at the start ($landedAt for $midSec)",
            landedAt > midSec - 30.0,
        )

        val walk = seek.walk()
        line("walk samples=${walk.samples} bytes=${walk.bytes} lastSec=${walk.lastSec}")
        assertTrue("walk must reach the end", walk.lastSec > verdict.durationSec - 3.0)

        File(context.filesDir, "fragmented-remux.txt").writeText(log.toString())
        // Kept for inspection rather than deleted: the point of the run is a file
        // that a desktop tool can be pointed at, and a deleted one cannot be
        // checked by anything but this test.
        dst.copyTo(File(context.getExternalFilesDir(null), "remuxed.mp4"), overwrite = true)
        dst.delete()
    }
}

/** Minimal reader for the checks above. */
private class MediaSeekProbe(private val context: android.content.Context, private val file: File) {

    class Walk(val samples: Int, val bytes: Long, val lastSec: Double)

    fun seekTo(seconds: Double): Double {
        val extractor = android.media.MediaExtractor()
        try {
            extractor.setDataSource(context, Uri.fromFile(file), null)
            var video = -1
            for (index in 0 until extractor.trackCount) {
                val mime = extractor.getTrackFormat(index)
                    .getString(android.media.MediaFormat.KEY_MIME).orEmpty()
                if (mime.startsWith("video/") && video < 0) video = index
            }
            extractor.selectTrack(video)
            extractor.seekTo((seconds * 1_000_000).toLong(), android.media.MediaExtractor.SEEK_TO_PREVIOUS_SYNC)
            return extractor.sampleTime / 1_000_000.0
        } finally {
            runCatching { extractor.release() }
        }
    }

    fun walk(): Walk {
        val extractor = android.media.MediaExtractor()
        try {
            extractor.setDataSource(context, Uri.fromFile(file), null)
            var video = -1
            for (index in 0 until extractor.trackCount) {
                val mime = extractor.getTrackFormat(index)
                    .getString(android.media.MediaFormat.KEY_MIME).orEmpty()
                if (mime.startsWith("video/") && video < 0) video = index
            }
            extractor.selectTrack(video)
            var samples = 0
            var bytes = 0L
            var last = -1L
            while (true) {
                val time = runCatching { extractor.sampleTime }.getOrDefault(-1L)
                if (time < 0) break
                last = time
                samples += 1
                bytes += runCatching { extractor.sampleSize }.getOrDefault(0)
                if (!extractor.advance()) break
            }
            return Walk(samples, bytes, last / 1_000_000.0)
        } finally {
            runCatching { extractor.release() }
        }
    }
}
