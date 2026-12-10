package com.sakura.encryptor.core.media

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The transcode plan, checked against the rules the desktop client and the CLI
 * use.
 *
 * These are the rules that decide whether the phone spends two seconds re-muxing
 * a file or twenty minutes re-encoding it, so getting them wrong is expensive in
 * a way the user sees directly: the wrong answer is either a long wait for no
 * change, or a "fixed" file that still will not seek.
 */
class TranscodePlanTest {

    private fun verdict(
        video: String = "h264",
        audio: String = "aac",
        gopSec: Double = 2.0,
        gopKnown: Boolean = true,
        fragmented: Boolean = false,
    ) = Streamability.Verdict(
        streamable = false,
        reason = Streamability.Reason.CONTAINER,
        container = "mkv",
        videoCodec = video,
        audioCodec = audio,
        videoMime = mimeFor(video),
        audioMime = mimeFor(audio),
        durationSec = 600.0,
        gopSec = gopSec,
        gopKnown = gopKnown,
        fragmented = fragmented,
    )

    private fun mimeFor(codec: String): String = when (codec) {
        "h264" -> "video/avc"
        "hevc" -> "video/hevc"
        "vp9" -> "video/x-vnd.on2.vp9"
        "av1", "av01" -> "video/av01"
        "aac" -> "audio/mp4a-latm"
        "opus" -> "audio/opus"
        "vorbis" -> "audio/vorbis"
        "mp3" -> "audio/mpeg"
        "ac3" -> "audio/ac3"
        else -> "video/x-unknown"
    }

    @Test
    fun `an mkv of h264 and aac is remuxed not re-encoded`() {
        // The common case: the container is the only problem, so every frame can
        // be copied. Re-encoding here would cost minutes and lose quality for a
        // file that only needed a new wrapper.
        val plan = TranscodePlan.of(verdict())

        assertTrue(plan.copyVideo)
        assertTrue(plan.copyAudio)
        assertFalse(plan.dropAudio)
        assertEquals(0f, plan.keyframeSec, 0f)
        assertTrue(plan.isPassthrough)
    }

    @Test
    fun `a sparse gop forces a video re-encode even when the container was the reason`() {
        // An MKV with H.264 is flagged for its container and can still have an
        // 8 s GOP. Copying the stream would carry that flaw into the output and
        // the user would get the same complaint back after waiting.
        val plan = TranscodePlan.of(verdict(gopSec = 8.0))

        assertFalse(plan.copyVideo)
        assertTrue(plan.copyAudio)
        assertEquals(1f, plan.keyframeSec, 0f)
        assertFalse(plan.isPassthrough)
    }

    @Test
    fun `a gop exactly at the limit is not sparse`() {
        // The rule is `> MAX_SEEK_GOP_SEC`, the same comparison the desktop
        // client makes. A boundary that disagreed by one comparison would make
        // the two clients disagree about the same file.
        val plan = TranscodePlan.of(verdict(gopSec = Streamability.MAX_SEEK_GOP_SEC))

        assertTrue(plan.copyVideo)
        assertEquals(0f, plan.keyframeSec, 0f)
    }

    @Test
    fun `an unmeasured gop does not force a re-encode`() {
        // A container with no index cannot be probed cheaply, so the interval is
        // unknown. Copying is the right answer for an unknown number: the codecs
        // are what the plan is for, and a guessed GOP would re-encode files that
        // were fine.
        val plan = TranscodePlan.of(verdict(gopSec = 0.0, gopKnown = false))

        assertTrue(plan.copyVideo)
    }

    @Test
    fun `a fragmented mp4 with good codecs is a passthrough`() {
        // The case that was slow: a fragmented MP4 of an ordinary H.264/AAC
        // recording. Every stream is already in the target format, so the only
        // work is rebuilding the index — a byte-moving job, not a re-encode.
        //
        // The bug that made it slow was upstream of this rule: the GOP probe
        // reported `duration × 8/9` because the extractor cannot seek in a
        // fragmented file, and that fake number tripped the sparse-GOP rule and
        // forced a full re-encode. Measured: 158 s and an output twice the size,
        // against 1.1 s once the probe was fixed.
        val plan = TranscodePlan.of(
            verdict(
                video = "h264",
                audio = "aac",
                gopSec = 0.0,
                gopKnown = false,
                fragmented = true,
            ),
        )

        assertTrue("video must be copied", plan.copyVideo)
        assertTrue("audio must be copied", plan.copyAudio)
        assertTrue("the whole job must be a passthrough", plan.isPassthrough)
        assertTrue("and it must unfragment", plan.unfragment)
        assertEquals("no keyframe forcing on a copy", 0f, plan.keyframeSec, 0f)
    }

    @Test
    fun `a webm-only codec is re-encoded because the target is mp4`() {
        // Chromium plays Vorbis — inside WebM. It does not play Vorbis in MP4,
        // and the target here is always MP4.
        val plan = TranscodePlan.of(verdict(video = "vp8", audio = "vorbis"))

        assertFalse(plan.copyVideo)
        assertFalse(plan.copyAudio)
    }

    @Test
    fun `codecs chromium plays in mp4 are copied`() {
        // Every one of these is in the MP4 set the desktop client uses, so the
        // phone must copy them too rather than "normalising" everything to
        // H.264.
        for (video in listOf("h264", "avc1", "hevc", "hvc1", "av01", "vp9", "vp09")) {
            val plan = TranscodePlan.of(verdict(video = video, gopSec = 2.0))
            assertTrue("$video should be copied", plan.copyVideo)
        }
        for (audio in listOf("aac", "mp3", "opus")) {
            val plan = TranscodePlan.of(verdict(audio = audio))
            assertTrue("$audio should be copied", plan.copyAudio)
        }
    }

    @Test
    fun `an unsupported audio codec is re-encoded but the video is kept`() {
        val plan = TranscodePlan.of(verdict(audio = "ac3"))

        assertTrue(plan.copyVideo)
        assertFalse(plan.copyAudio)
        assertFalse(plan.dropAudio)
    }

    @Test
    fun `a source with no audio track gets no audio track`() {
        // Inventing silence would change the file's duration and size for no
        // reason, and the plan has no business adding a stream the user never
        // had.
        val plan = TranscodePlan.of(verdict(audio = ""))

        assertTrue(plan.dropAudio)
        assertFalse(plan.copyAudio)
        assertTrue(plan.isPassthrough)
    }

    @Test
    fun `a fragmented mp4 is marked for unfragmenting`() {
        val plan = TranscodePlan.of(verdict(fragmented = true))

        assertTrue(plan.unfragment)
        // Unfragmenting is a re-mux, not a re-encode: nothing about the media
        // changes, so a feature-length file is still a few seconds of work.
        assertTrue(plan.copyVideo)
        assertTrue(plan.copyAudio)
    }

    @Test
    fun `a file that was never probed is re-encoded rather than copied`() {
        // Copying an unknown codec is how a "transcoded" file ends up still
        // unplayable, so the conservative plan wins when nothing is known.
        val plan = TranscodePlan.of(null)

        assertFalse(plan.copyVideo)
        assertFalse(plan.copyAudio)
        assertTrue(plan.dropAudio)
        assertEquals(1f, plan.keyframeSec, 0f)
    }

    @Test
    fun `codec sets match the desktop client`() {
        // Pinned, because these are a contract with `ske_desktop` and
        // `ske_cli`: a codec added on one side and not the other is a file that
        // one client fixes and the other does not.
        assertEquals(
            setOf("h264", "avc", "avc1", "hevc", "h265", "hvc1", "hev1", "av01", "vp9", "vp09"),
            Streamability.mp4VideoCodecs,
        )
        assertEquals(setOf("aac", "mp3", "opus"), Streamability.mp4AudioCodecs)
    }
}
