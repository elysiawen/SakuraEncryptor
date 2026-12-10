package com.sakura.encryptor.core.media

import android.content.Context
import android.media.MediaExtractor
import android.media.MediaFormat
import android.net.Uri
import android.os.SystemClock
import java.io.File
import java.io.IOException

/**
 * Whether a video will play in the web player, judged before it is encrypted.
 *
 * The desktop client shells out to ffprobe; a phone has no such tool, so this
 * reads the container with [MediaExtractor] instead. That is the platform's own
 * demuxer, which means it reports the same MIME and codec names Android itself
 * uses — and, more importantly, it refuses exactly the containers the phone
 * cannot open.
 *
 * The rules are the web player's, not Android's, because the whole point is the
 * browser: a file the phone plays happily can still fail in Chromium, and the
 * user only finds out after uploading it.
 */
object Streamability {

    /**
     * Longest keyframe interval that still seeks comfortably, in seconds.
     *
     * The same number the desktop client and the CLI use, and for the same
     * measured reason: a 1 s GOP seeks in ~70 ms fetching a fifth of the file,
     * an 8 s GOP takes ~390 ms and fetches nearly all of it. The cost is
     * decoding forward from the keyframe, not the bytes read, so the interval
     * itself is the signal. Keeping the constant identical matters more than
     * the exact value: a file the desktop offers to fix and the phone calls
     * fine is a bug the user cannot explain.
     */
    const val MAX_SEEK_GOP_SEC = 5.0

    /** Where a judgement came from, so the UI can explain itself. */
    enum class Reason {
        /** Fine. */
        OK,

        /** The container is one the web player will not demux at all. */
        CONTAINER,

        /** The video codec is not in the container's accepted set. */
        VIDEO_CODEC,

        /** The audio codec is not in the container's accepted set. */
        AUDIO_CODEC,

        /** No video track at all — an audio file with a video extension. */
        NO_VIDEO,

        /**
         * The file is a fragmented MP4: valid, playable by ffmpeg, and
         * unplayable over a plain HTTP range endpoint, because there is no
         * single index to seek with.
         */
        FRAGMENTED,

        /** Keyframes are too far apart, so every seek decodes most of the file. */
        KEYFRAMES,

        /** The file could not be opened; nothing can be said about it. */
        UNREADABLE,
    }

    data class Verdict(
        val streamable: Boolean,
        val reason: Reason,
        val container: String = "",
        /** Short codec names, the ones the desktop client prints. */
        val videoCodec: String = "",
        val audioCodec: String = "",
        val probed: Boolean = true,
        /** Android MIME of the tracks, which is what the transcoder needs. */
        val videoMime: String = "",
        val audioMime: String = "",
        /** Picture size, so the transcoder can pick a sane encoding bitrate. */
        val width: Int = 0,
        val height: Int = 0,
        val durationSec: Double = 0.0,
        /**
         * Measured keyframe interval. `gopKnown` says whether the number was
         * measured rather than assumed, so the plan never reads a 0 that only
         * means "nobody looked".
         */
        val gopSec: Double = 0.0,
        val gopKnown: Boolean = false,
        /** Fragmented MP4: `moof` boxes instead of one `moov`. */
        val fragmented: Boolean = false,
    ) {
        companion object {
            fun ok() = Verdict(streamable = true, reason = Reason.OK)
            fun unreadable() = Verdict(streamable = true, reason = Reason.UNREADABLE, probed = false)
        }
    }

    /**
     * Containers the web player demuxes, with the codecs each one accepts.
     *
     * Per container rather than global, because Chromium's limit here is the
     * demuxer: H.264 plays inside MP4 and not inside WebM, and Vorbis plays
     * inside WebM and not inside MP4.
     */
    private val MP4_VIDEO = setOf("h264", "avc", "avc1", "hevc", "h265", "hvc1", "hev1", "av01", "vp9", "vp09")
    private val MP4_AUDIO = setOf("aac", "mp3", "opus")
    private val WEBM_VIDEO = setOf("vp8", "vp9", "vp09", "av01", "av1")
    private val WEBM_AUDIO = setOf("opus", "vorbis")

    /** Extensions that mean "MP4 family" to the web player. */
    private val MP4_EXTS = setOf("mp4", "m4v", "mov", "m4a", "3gp", "3g2")

    /** Extensions the web player will not play, whatever is inside them. */
    private val REJECTED_EXTS = setOf("mkv", "ts", "m2ts", "avi", "wmv", "flv", "ogv", "rmvb", "rm", "mpg", "mpeg", "vob")

    /**
     * Containers whose sample index makes a seek cheap.
     *
     * The keyframe probe below seeks; on a container with an index that is a
     * table lookup, and on one without it is a scan of everything before the
     * target. A transport stream has no index, so measuring it would read the
     * file to answer a question about it. Those keep `gopKnown = false`, and
     * the transcode plan then leaves the video stream alone rather than
     * guessing.
     */
    private val GOP_MEASURABLE_EXTS = MP4_EXTS + setOf("webm", "mkv")

    private val VIDEO_EXTS = setOf(
        "mp4", "m4v", "mov", "mkv", "webm", "avi", "ts", "m2ts", "wmv", "flv",
        "ogv", "3gp", "3g2", "mpg", "mpeg", "vob", "rmvb", "rm",
    )

    fun isVideoFile(name: String): Boolean =
        name.substringAfterLast('.', "").lowercase() in VIDEO_EXTS

    /**
     * Judge one source.
     *
     * Never throws: a file that cannot be opened is reported as unreadable and
     * treated as fine, because blocking an encrypt over a probe failure would be
     * worse than encrypting a file that might not stream.
     */
    fun inspect(context: Context, uri: Uri, name: String): Verdict {
        val ext = name.substringAfterLast('.', "").lowercase()

        val rejected = ext in REJECTED_EXTS
        val isMp4 = ext in MP4_EXTS
        val isWebm = ext == "webm"
        if (!rejected && !isMp4 && !isWebm) {
            // Not a container the web player knows. Silence is right here: the
            // caller only asks about videos, and guessing at unknown extensions
            // produces false alarms on files that play fine.
            return Verdict.ok()
        }

        // A rejected container is still probed, even though the verdict is
        // already decided: the transcoder reads the codecs and the keyframe
        // interval out of this object, and "MKV with H.264 and an 8 s GOP" is
        // the case that most needs both numbers.
        val probe = runCatching { probe(context, uri, ext) }.getOrNull()
        if (probe == null) {
            return if (rejected) {
                Verdict(streamable = false, reason = Reason.CONTAINER, container = ext, probed = false)
            } else {
                Verdict.unreadable()
            }
        }

        val video = probe.video
            ?: return Verdict(
                streamable = false,
                reason = Reason.NO_VIDEO,
                container = ext,
                audioCodec = probe.audio?.let { shortCodec(it.mime) } ?: "",
                audioMime = probe.audio?.mime.orEmpty(),
                durationSec = probe.durationSec,
            )
        val audio = probe.audio

        val base = Verdict(
            streamable = true,
            reason = Reason.OK,
            container = ext,
            videoCodec = shortCodec(video.mime),
            audioCodec = audio?.let { shortCodec(it.mime) } ?: "",
            videoMime = video.mime,
            audioMime = audio?.mime.orEmpty(),
            width = video.width,
            height = video.height,
            durationSec = probe.durationSec,
            gopSec = probe.gopSec,
            gopKnown = probe.gopKnown,
            fragmented = probe.fragmented,
        )

        // The container check comes next: MKV full of H.264 is still
        // unplayable, and reporting "h264 is fine" for it would be actively
        // misleading.
        if (rejected) return base.copy(streamable = false, reason = Reason.CONTAINER)

        // A fragmented MP4 is a layout problem, not a codec one, which is
        // exactly why it went unnoticed for so long: the codecs inside are
        // usually fine, and the file plays in every desktop player.
        if (probe.fragmented) return base.copy(streamable = false, reason = Reason.FRAGMENTED)

        val videoOk = normalise(video.mime) in (if (isMp4) MP4_VIDEO else WEBM_VIDEO)
        if (!videoOk) return base.copy(streamable = false, reason = Reason.VIDEO_CODEC)

        // A file with no audio track is fine; a file with audio the web player
        // cannot decode is not, even though the picture would show.
        if (audio != null) {
            val audioOk = normalise(audio.mime) in (if (isMp4) MP4_AUDIO else WEBM_AUDIO)
            if (!audioOk) return base.copy(streamable = false, reason = Reason.AUDIO_CODEC)
        }

        // A long interval only matters if the file is long enough for skipping
        // past it to be worth anything. A clip under ~6 s is exempt: there is
        // nothing to skip to, and a re-encode would be pure waste.
        val tooShortToMatter = probe.durationSec > 0 && probe.durationSec <= MAX_SEEK_GOP_SEC * 1.2
        if (probe.gopKnown && probe.gopSec > MAX_SEEK_GOP_SEC && !tooShortToMatter) {
            return base.copy(streamable = false, reason = Reason.KEYFRAMES)
        }

        return base
    }

    private data class Track(val mime: String, val width: Int = 0, val height: Int = 0)

    /** `MediaFormat` throws on a missing key, and a missing key is not an error here. */
    private fun MediaFormat.intOrZero(key: String): Int =
        if (containsKey(key)) runCatching { getInteger(key) }.getOrDefault(0) else 0

    private data class Probe(
        val video: Track?,
        val audio: Track?,
        val durationSec: Double,
        val gopSec: Double,
        val gopKnown: Boolean,
        val fragmented: Boolean,
    )

    private fun probe(context: Context, uri: Uri, ext: String): Probe {
        val extractor = MediaExtractor()
        try {
            extractor.setDataSource(context, uri, null)
            var video: Track? = null
            var audio: Track? = null
            var durationUs = 0L
            for (index in 0 until extractor.trackCount) {
                val format = extractor.getTrackFormat(index)
                val mime = format.getString(MediaFormat.KEY_MIME) ?: continue
                val duration = if (format.containsKey(MediaFormat.KEY_DURATION)) {
                    format.getLong(MediaFormat.KEY_DURATION)
                } else {
                    0L
                }
                if (duration > durationUs) durationUs = duration
                when {
                    mime.startsWith("video/") && video == null -> video = Track(
                        mime = mime,
                        width = format.intOrZero(MediaFormat.KEY_WIDTH),
                        height = format.intOrZero(MediaFormat.KEY_HEIGHT),
                    )
                    mime.startsWith("audio/") && audio == null -> audio = Track(mime)
                }
            }
            val durationSec = durationUs / 1_000_000.0

            // The keyframe probe needs the extractor, so it happens before the
            // release. Everything else can be decided from the formats alone.
            val gop = if (ext in GOP_MEASURABLE_EXTS) measureGop(extractor, durationSec) else Gop(0.0, false)

            return Probe(
                video = video,
                audio = audio,
                durationSec = durationSec,
                gopSec = gop.gopSec,
                gopKnown = gop.known,
                fragmented = ext in MP4_EXTS && isFragmented(context, uri),
            )
        } finally {
            runCatching { extractor.release() }
        }
    }

    private data class Gop(val gopSec: Double, val known: Boolean)

    /**
     * Estimate the keyframe interval from the sample index.
     *
     * The desktop client reads every packet's `K` flag from ffprobe and takes
     * the median gap. A phone has no packet list to read: [MediaExtractor]
     * exposes samples one `advance()` at a time, and advancing a sample means
     * reading its bytes — a full walk of a feature film would push the whole
     * file through the extractor just to look at frame flags.
     *
     * So this is a probe rather than a walk: seek to points spread over the
     * file and ask where the sync sample before each one sits. That gap is what
     * a seek has to decode through, which is the quantity the rule is about.
     *
     * The **maximum** is taken, not the median, and that is deliberate: a
     * handful of probes samples the GOP sparsely, so the median of eight probes
     * on an 8 s GOP is 4 s and would miss the 5 s rule entirely, while the
     * probe that happens to land near the end of a GOP reveals it.
     *
     * A file with a single keyframe is the worst case, not an unknown one: every
     * probe then reports a gap of nearly the whole duration, which is a lower
     * bound the caller can trust.
     *
     * ## Why the result is checked before it is believed
     *
     * A fragmented MP4 keeps its sample index in `moof` boxes spread through the
     * file, not in one `moov` table, and [MediaExtractor] seeks by reading that
     * table. On such a file every `seekTo` silently lands on the **first**
     * sample instead of failing: measured on a 17-minute fragmented MP4, all
     * eight probes — with `SEEK_TO_PREVIOUS_SYNC`, `SEEK_TO_NEXT_SYNC` and
     * `SEEK_TO_CLOSEST_SYNC` alike — returned `sampleTime = 66 733 µs`
     * regardless of where they were asked to go.
     *
     * That turns the maximum into `duration × 8/9`, which reads as "one
     * keyframe for the whole file" and is not a measurement at all. Believing it
     * made the plan force a full re-encode of a file that only needed
     * re-muxing: 158 s instead of a few seconds, and an output twice the size of
     * the source. So a probe whose answers do not vary with its question is
     * reported as unknown, and the plan then leaves the video stream alone.
     */
    private fun measureGop(extractor: MediaExtractor, durationSec: Double): Gop {
        if (durationSec <= 0) return Gop(0.0, false)

        val videoTrack = (0 until extractor.trackCount).firstOrNull { index ->
            extractor.getTrackFormat(index).getString(MediaFormat.KEY_MIME)
                ?.startsWith("video/") == true
        } ?: return Gop(0.0, false)
        extractor.selectTrack(videoTrack)

        val startedAt = SystemClock.elapsedRealtime()
        val durationUs = (durationSec * 1_000_000).toLong()
        var worst = 0.0
        var probes = 0
        val sampleTimes = ArrayList<Long>(GOP_PROBE_COUNT)
        for (step in 1..GOP_PROBE_COUNT) {
            // An extractor without an index answers a seek by scanning; the
            // budget keeps that from turning staging into a full read.
            if (SystemClock.elapsedRealtime() - startedAt > GOP_PROBE_BUDGET_MS) break
            val at = durationUs * step / (GOP_PROBE_COUNT + 1)
            extractor.seekTo(at, MediaExtractor.SEEK_TO_PREVIOUS_SYNC)
            val sync = extractor.sampleTime
            if (sync < 0) continue
            probes += 1
            sampleTimes += sync
            val gap = (at - sync) / 1_000_000.0
            if (gap > worst) worst = gap
        }

        // Every probe answered with the same sample: the extractor is not
        // seeking, it is refusing to. Whatever the number is, it did not come
        // from the file's keyframe layout.
        if (probes >= 2 && sampleTimes.distinct().size == 1) return Gop(0.0, false)

        // A gap that covers essentially the whole file is either a single
        // keyframe or a broken index, and the two are indistinguishable from
        // here. The caller treats an unknown interval as "do not re-encode",
        // which is the safe reading: a sparse GOP costs a slow seek, while
        // re-encoding a fine file costs minutes.
        if (worst >= durationSec * 0.9) return Gop(0.0, false)

        return Gop(worst, probes >= 2)
    }

    private const val GOP_PROBE_COUNT = 8
    private const val GOP_PROBE_BUDGET_MS = 1_200L

    /**
     * How much of the head is read when looking for a `moof` box.
     *
     * A fragmented file starts with `ftyp`, a small init-segment `moov`, and
     * then its first `moof` — a few kilobytes at most. A progressive file puts
     * a huge `moov` or a huge `mdat` there instead, and either one stops the
     * walk. So a quarter of a megabyte is enough to tell them apart without
     * reading the file, and a file that cannot be decided inside that window is
     * reported as not fragmented rather than guessed at.
     */
    private const val HEAD_BYTES = 256 * 1024

    /**
     * Whether the file is a fragmented MP4.
     *
     * A fragmented file repeats `moof`/`mdat` pairs instead of one `moov`
     * holding every sample index. It is a perfectly valid MP4, and every
     * desktop player opens it, but Chromium cannot play it from a plain HTTP
     * range endpoint: there is no index to seek with, so the player walks
     * forward issuing range request after range request. Measured on a real
     * 143 MB file with this layout, 74 MB was fetched and `loadedmetadata`
     * never fired at all.
     *
     * Detected from the atom chain rather than from the MIME, because the
     * extractor reports a fragmented MP4 as plain `video/mp4` — the layout is
     * the only evidence.
     */
    private fun isFragmented(context: Context, uri: Uri): Boolean {
        val head = runCatching {
            context.contentResolver.openInputStream(uri)?.use { input ->
                val buffer = ByteArray(HEAD_BYTES)
                var read = 0
                while (read < buffer.size) {
                    val count = input.read(buffer, read, buffer.size - read)
                    if (count <= 0) break
                    read += count
                }
                buffer.copyOf(read)
            }
        }.getOrNull() ?: return false
        return atomWalk(head).contains("moof")
    }

    /** Top-level box types in file order, as far as [head] reaches. */
    private fun atomWalk(head: ByteArray): List<String> {
        val atoms = ArrayList<String>()
        var offset = 0L
        while (offset + 8 <= head.size) {
            val start = offset.toInt()
            var size = readUInt32(head, start).toLong()
            val type = String(head, start + 4, 4, Charsets.ISO_8859_1)
            // A box header is four printable characters; anything else means
            // this is not an ISO-BMFF file and the walk has no business here.
            if (type.any { it.code < 0x20 || it.code > 0x7e }) break
            atoms += type
            if (type == "moof") break
            if (size == 1L) {
                if (offset + 16 > head.size) break
                size = readUInt64(head, start + 8)
            } else if (size == 0L) {
                // "To end of file": nothing can follow, so stop here.
                break
            }
            if (size < 8) break
            offset += size
        }
        return atoms
    }

    private fun readUInt32(bytes: ByteArray, offset: Int): Long {
        var value = 0L
        for (index in 0 until 4) {
            value = (value shl 8) or (bytes[offset + index].toLong() and 0xff)
        }
        return value
    }

    private fun readUInt64(bytes: ByteArray, offset: Int): Long {
        var value = 0L
        for (index in 0 until 8) {
            value = (value shl 8) or (bytes[offset + index].toLong() and 0xff)
        }
        return value
    }

    /**
     * Android reports `video/avc`, `audio/mp4a-latm`, `audio/ac3`; the rule sets
     * are written in the short names the desktop client gets from ffprobe, so
     * the MIME has to be translated before it can be compared.
     */
    private fun normalise(mime: String): String = when (mime.lowercase()) {
        "video/avc" -> "h264"
        "video/hevc" -> "hevc"
        "video/x-vnd.on2.vp8" -> "vp8"
        "video/x-vnd.on2.vp9" -> "vp9"
        "video/av01" -> "av01"
        "video/mp4v-es" -> "mpeg4"
        "video/3gpp" -> "h263"
        "video/mpeg2" -> "mpeg2"
        "audio/mp4a-latm" -> "aac"
        "audio/mpeg" -> "mp3"
        "audio/opus" -> "opus"
        "audio/vorbis" -> "vorbis"
        "audio/ac3" -> "ac3"
        "audio/eac3" -> "eac3"
        "audio/flac" -> "flac"
        "audio/raw" -> "pcm"
        else -> mime.substringAfter('/').lowercase()
    }

    /** The short name for display: `video/avc` reads better as `h264`. */
    private fun shortCodec(mime: String): String = normalise(mime)

    /** Judge a plain file, for the paths that are not SAF URIs. */
    fun inspect(context: Context, file: File): Verdict =
        inspect(context, Uri.fromFile(file), file.name)

    // ── Test seams ──────────────────────────────────────────────
    //
    // The container rules decide before any file is opened, so they can be
    // checked on the JVM; the codec rules cannot, because `MediaExtractor` is
    // framework code that only exists on a device. Exposing just this much keeps
    // the tested part and the untested part honestly separated.

    internal fun inspectForTest(name: String): Verdict {
        val ext = name.substringAfterLast('.', "").lowercase()
        if (ext in REJECTED_EXTS) {
            return Verdict(streamable = false, reason = Reason.CONTAINER, container = ext)
        }
        return Verdict.ok()
    }

    internal val mp4VideoForTest: Set<String> get() = MP4_VIDEO
    internal val mp4AudioForTest: Set<String> get() = MP4_AUDIO
    internal val webmVideoForTest: Set<String> get() = WEBM_VIDEO
    internal val webmAudioForTest: Set<String> get() = WEBM_AUDIO

    /** The codec sets the transcode plan copies, shared with the desktop client. */
    internal val mp4VideoCodecs: Set<String> get() = MP4_VIDEO
    internal val mp4AudioCodecs: Set<String> get() = MP4_AUDIO
}
