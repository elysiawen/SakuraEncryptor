package com.sakura.encryptor.core.media

import android.net.Uri
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import kotlinx.coroutines.runBlocking
import java.io.File

/**
 * Measures what a real transcode of a real file actually costs.
 *
 * Written after a user reported "61 MB takes a second per percent" on a file
 * that the rules say should only need re-muxing. The number had to come from the
 * device: the plan can be checked on the JVM, but whether the transformer honours
 * it — and what the encoder is actually asked to do — cannot.
 *
 * The file is not an asset. A 64 MB fixture in the test APK would slow every
 * install down for one measurement, so the test reads
 * `files/probe/v.mp4` from the app's own external directory and skips when it is
 * not there. Push it with:
 *
 * ```
 * adb push v.mp4 /sdcard/Android/data/com.sakura.encryptor/files/probe/v.mp4
 * ```
 */
@RunWith(AndroidJUnit4::class)
class TranscodeTimingTest {

    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    private fun probeFile(): File? =
        // Internal storage rather than the external one: `/sdcard/Android/data`
        // is not readable through `run-as` on Android 11+, so a file pushed
        // there cannot be checked for and the test would silently skip. This
        // path is also what a real encrypt uses, since a picked document is
        // copied into the cache before it is transcoded.
        listOf(
            File(context.filesDir, "probe.mp4"),
            File(context.cacheDir, "probe.mp4"),
            File(context.getExternalFilesDir(null), "probe/v.mp4"),
        ).firstOrNull { it.isFile }

    @Test
    fun measureTheRealFile(): Unit = runBlocking {
        val source = probeFile()
        org.junit.Assume.assumeTrue("probe/v.mp4 not pushed", source != null)
        source!!

        val verdict = Streamability.inspect(context, Uri.fromFile(source), source.name)
        val plan = TranscodePlan.of(verdict)
        val log = StringBuilder()

        fun line(text: String) {
            log.appendLine(text)
            println(text)
        }

        line("=== STREAMABILITY ===")
        line("name=${source.name} size=${source.length()}")
        line("container=${verdict.container} video=${verdict.videoCodec} audio=${verdict.audioCodec}")
        line("size=${verdict.width}x${verdict.height} durationSec=${verdict.durationSec}")
        line("gopSec=${verdict.gopSec} gopKnown=${verdict.gopKnown} fragmented=${verdict.fragmented}")
        line("streamable=${verdict.streamable} reason=${verdict.reason}")
        line("videoMime=${verdict.videoMime} audioMime=${verdict.audioMime}")
        line("=== PLAN ===")
        line("copyVideo=${plan.copyVideo} copyAudio=${plan.copyAudio} dropAudio=${plan.dropAudio}")
        line("keyframeSec=${plan.keyframeSec} unfragment=${plan.unfragment} passthrough=${plan.isPassthrough}")

        assertTrue("a fragmented MP4 must be flagged", verdict.fragmented)

        val transcoder = VideoTranscoder(context)
        val samples = ArrayList<Pair<Long, Float>>()
        val startedAt = System.currentTimeMillis()
        var lastLog = 0L

        val out = transcoder.transcode(source, verdict) { ratio ->
            val now = System.currentTimeMillis()
            samples += now - startedAt to ratio
            if (now - lastLog > 2000) {
                lastLog = now
                line("progress ${(ratio * 100).toInt()}% at ${(now - startedAt) / 1000.0}s")
            }
        }
        val elapsed = System.currentTimeMillis() - startedAt

        val mediaDurationSec = verdict.durationSec
        val speed = if (elapsed > 0) mediaDurationSec / (elapsed / 1000.0) else 0.0

        line("=== RESULT ===")
        line("elapsedMs=$elapsed outputBytes=${out.length()}")
        line("sourceBytes=${source.length()} ratio=${out.length().toDouble() / source.length()}")
        line("mediaDurationSec=$mediaDurationSec speed=${"%.2f".format(speed)}x realtime")
        line("progressSamples=${samples.size}")

        // The output's own layout, which is the thing the whole feature exists
        // for: a streamable MP4 has its index before its media data.
        val head = out.inputStream().use { input ->
            val buffer = ByteArray(64 * 1024)
            val read = input.read(buffer)
            buffer.copyOf(read.coerceAtLeast(0))
        }
        line("outputHasMoof=${String(head, Charsets.ISO_8859_1).contains("moof")}")
        val moovAt = String(head, Charsets.ISO_8859_1).indexOf("moov")
        val mdatAt = String(head, Charsets.ISO_8859_1).indexOf("mdat")
        line("outputMoovOffset=$moovAt outputMdatOffset=$mdatAt faststart=${moovAt in 0 until mdatAt}")

        File(context.filesDir, "transcode-timing.txt").writeText(log.toString())

        assertNotNull(out)
        assertTrue("output must not be empty", out.length() > 0)
        out.delete()
    }
}
