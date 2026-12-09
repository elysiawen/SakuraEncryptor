package com.sakura.encryptor.core.media

import android.content.Context
import android.media.MediaExtractor
import android.media.MediaFormat
import android.net.Uri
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

        /** The file could not be opened; nothing can be said about it. */
        UNREADABLE,
    }

    data class Verdict(
        val streamable: Boolean,
        val reason: Reason,
        val container: String = "",
        val videoCodec: String = "",
        val audioCodec: String = "",
        val probed: Boolean = true,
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

        // The container check comes first: MKV full of H.264 is still unplayable,
        // and reporting "h264 is fine" for it would be actively misleading.
        if (ext in REJECTED_EXTS) {
            return Verdict(streamable = false, reason = Reason.CONTAINER, container = ext)
        }
        val isMp4 = ext in MP4_EXTS
        val isWebm = ext == "webm"
        if (!isMp4 && !isWebm) {
            // Not a container the web player knows. Silence is right here: the
            // caller only asks about videos, and guessing at unknown extensions
            // produces false alarms on files that play fine.
            return Verdict.ok()
        }

        val tracks = runCatching { readTracks(context, uri) }.getOrNull()
            ?: return Verdict.unreadable()

        val video = tracks.firstOrNull { it.isVideo }
            ?: return Verdict(streamable = false, reason = Reason.NO_VIDEO, container = ext)
        val audio = tracks.firstOrNull { it.isAudio }

        val videoOk = normalise(video.mime) in (if (isMp4) MP4_VIDEO else WEBM_VIDEO)
        if (!videoOk) {
            return Verdict(
                streamable = false,
                reason = Reason.VIDEO_CODEC,
                container = ext,
                videoCodec = shortCodec(video.mime),
                audioCodec = audio?.let { shortCodec(it.mime) } ?: "",
            )
        }

        // A file with no audio track is fine; a file with audio the web player
        // cannot decode is not, even though the picture would show.
        if (audio != null) {
            val audioOk = normalise(audio.mime) in (if (isMp4) MP4_AUDIO else WEBM_AUDIO)
            if (!audioOk) {
                return Verdict(
                    streamable = false,
                    reason = Reason.AUDIO_CODEC,
                    container = ext,
                    videoCodec = shortCodec(video.mime),
                    audioCodec = shortCodec(audio.mime),
                )
            }
        }

        return Verdict.ok()
    }

    private data class Track(val mime: String, val isVideo: Boolean, val isAudio: Boolean)

    private fun readTracks(context: Context, uri: Uri): List<Track> {
        val extractor = MediaExtractor()
        try {
            extractor.setDataSource(context, uri, null)
            val tracks = mutableListOf<Track>()
            for (index in 0 until extractor.trackCount) {
                val format = extractor.getTrackFormat(index)
                val mime = format.getString(MediaFormat.KEY_MIME) ?: continue
                tracks += Track(
                    mime = mime,
                    isVideo = mime.startsWith("video/"),
                    isAudio = mime.startsWith("audio/"),
                )
            }
            return tracks
        } finally {
            runCatching { extractor.release() }
        }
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
}
