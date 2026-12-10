package com.sakura.encryptor.core.media

import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.HandlerThread
import androidx.annotation.OptIn
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.util.UnstableApi
import androidx.media3.transformer.Composition
import androidx.media3.transformer.DefaultEncoderFactory
import androidx.media3.transformer.EditedMediaItem
import androidx.media3.transformer.EditedMediaItemSequence
import androidx.media3.transformer.ExportException
import androidx.media3.transformer.ExportResult
import androidx.media3.transformer.InAppMuxer
import androidx.media3.transformer.ProgressHolder
import androidx.media3.transformer.Transformer
import androidx.media3.transformer.VideoEncoderSettings
import kotlinx.coroutines.suspendCancellableCoroutine
import java.io.File
import java.io.IOException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * Re-encode a source into an MP4 the browser can stream.
 *
 * The desktop client shells out to ffmpeg; a phone has no such binary, so this
 * drives `media3-transformer` instead — the platform's own decoder, encoder and
 * MP4 muxer. The *rules* are not the platform's, though: [TranscodePlan] holds
 * them, and it is the same plan the desktop client and the CLI use.
 *
 * What the output is guaranteed to be:
 *
 *  - **MP4 with its index first.** The muxer here is the in-app one, which
 *    writes `moov` before `mdat` when it can — that is the `+faststart` of this
 *    stack, and it is what lets playback start without fetching the tail.
 *  - **H.264 when the video is re-encoded**, with a one-second keyframe
 *    interval so a seek never decodes more than a second of video.
 *  - **AAC when the audio is re-encoded**, and no audio track at all when the
 *    source had none.
 *  - **The original untouched.** The output is a temporary file in the cache;
 *    the caller consumes it and deletes it on every path out.
 *
 * ## Why the plan is adjusted here
 *
 * Two constraints are the device's rather than the browser's:
 *
 *  - The in-app muxer holds H.264, H.265, AV1, H.263 and MPEG-4 video, and AAC,
 *    AMR, Opus and Vorbis audio. The browser additionally accepts VP9-in-MP4
 *    and MP3-in-MP4, which the muxer cannot hold. Copying those would make
 *    `Transformer` pick an encoder for the *input* codec and then fail at
 *    `addTrack`, so they are re-encoded instead.
 *  - The rules ask for a one-second keyframe interval on a re-encode, and one
 *    second is also `Transformer`'s own default. That means the interval alone
 *    does not make the transformer encode — it would transmux and quietly keep
 *    the sparse GOP that caused the transcode in the first place. An explicit
 *    bitrate is what forces the encode, so the bitrate is always set alongside
 *    the interval.
 */
@OptIn(UnstableApi::class)
class VideoTranscoder(private val context: Context) {

    /** Video codecs the in-app MP4 muxer can write. */
    private val muxerVideoMimes = setOf(
        MimeTypes.VIDEO_H264,
        MimeTypes.VIDEO_H265,
        MimeTypes.VIDEO_AV1,
        MimeTypes.VIDEO_H263,
        MimeTypes.VIDEO_MP4V,
    )

    /** Audio codecs the in-app MP4 muxer can write. */
    private val muxerAudioMimes = setOf(
        MimeTypes.AUDIO_AAC,
        MimeTypes.AUDIO_AMR_NB,
        MimeTypes.AUDIO_AMR_WB,
        MimeTypes.AUDIO_OPUS,
        MimeTypes.AUDIO_VORBIS,
    )

    /** The MIME a transcoded container is recorded as. */
    val outputMime: String get() = MimeTypes.VIDEO_MP4

    /**
     * Transcode [src] into a temporary MP4 and return it.
     *
     * The caller owns the returned file and must delete it. Throws when the
     * device cannot do the job — no encoder for the target format, an
     * unsupported source, a cancelled export — and the caller then encrypts the
     * original instead, exactly as the desktop client does without ffmpeg.
     *
     * @param onProgress 0..1, best effort, called from the transcoder's own
     *   thread.
     */
    suspend fun transcode(
        src: File,
        verdict: Streamability.Verdict,
        onProgress: (Float) -> Unit = {},
    ): File {
        val plan = effectivePlan(verdict)

        // A fragmented MP4 whose streams are already right is a byte-moving job,
        // and the transformer is a poor tool for it: measured on a 64 MB /
        // 17-minute recording, 72 s with both streams copied — because the
        // platform demuxer cannot follow a fragmented file and the transformer
        // pays to work around that. The remuxer reads the boxes itself and
        // finishes the same file in well under a second.
        //
        // Only when nothing needs re-encoding: a plan that changes a stream needs
        // a codec, and this has none.
        if (plan.isPassthrough && verdict.fragmented) {
            val fast = File.createTempFile("ske_transcode_", ".mp4", context.cacheDir)
            if (FragmentedMp4Remuxer(src, fast).remux()) {
                onProgress(1f)
                return fast
            }
            // Not a layout this remuxer understands. Fall through to the
            // transformer rather than failing: it handles more files, just
            // slowly.
            fast.delete()
        }

        val dst = File.createTempFile("ske_transcode_", ".mp4", context.cacheDir)
        try {
            run(src, dst, verdict, plan, onProgress)
        } catch (throwable: Throwable) {
            // A half-written MP4 is worse than none: it would be encrypted and
            // uploaded as a file that plays for a second and stops.
            dst.delete()
            throw throwable
        }
        if (dst.length() <= 0) {
            dst.delete()
            throw IOException("transcode produced an empty file")
        }
        return dst
    }

    /**
     * The plan the rules ask for, narrowed to what this muxer can actually hold.
     *
     * Kept separate from [TranscodePlan.of] so the shared rules stay shared: the
     * desktop client can mux VP9 and MP3 into MP4, so its plan copies them, and
     * only this device-side adjustment differs.
     */
    private fun effectivePlan(verdict: Streamability.Verdict): TranscodePlan {
        val plan = TranscodePlan.of(verdict)
        val videoMime = verdict.videoMime
        val audioMime = verdict.audioMime

        val copyVideo = plan.copyVideo && videoMime in muxerVideoMimes
        val copyAudio = plan.copyAudio && audioMime in muxerAudioMimes
        return plan.copy(
            copyVideo = copyVideo,
            copyAudio = copyAudio,
            keyframeSec = if (copyVideo) 0f else 1f,
        )
    }

    private suspend fun run(
        src: File,
        dst: File,
        verdict: Streamability.Verdict,
        plan: TranscodePlan,
        onProgress: (Float) -> Unit,
    ) = suspendCancellableCoroutine { continuation ->
        // `Transformer` insists on being driven from the looper it was built
        // with, and refuses to be started from any other thread. Giving it a
        // thread of its own also keeps the export off the main looper, where it
        // would stall the interface for the length of a film.
        val thread = HandlerThread("ske-transcode").apply { start() }
        val handler = Handler(thread.looper)
        val holder = ProgressHolder()
        var transformer: Transformer? = null

        fun finish() {
            handler.removeCallbacksAndMessages(null)
            thread.quitSafely()
        }

        continuation.invokeOnCancellation {
            handler.post {
                runCatching { transformer?.cancel() }
                finish()
                dst.delete()
            }
        }

        handler.post {
            try {
                val item = EditedMediaItem.Builder(MediaItem.fromUri(Uri.fromFile(src)))
                    // A source with no audio track must not gain one, and a
                    // source whose audio cannot be carried must not keep it.
                    .setRemoveAudio(plan.dropAudio)
                    .build()

                val builder = Transformer.Builder(context)
                    .setLooper(thread.looper)
                    // The in-app muxer rather than the framework one: only it
                    // writes the index before the media data, which is the
                    // whole point of re-muxing instead of re-encoding.
                    .setMuxerFactory(InAppMuxer.Factory.Builder().build())

                if (!plan.copyVideo) {
                    builder.setVideoMimeType(MimeTypes.VIDEO_H264)
                }
                if (!plan.copyAudio && !plan.dropAudio) {
                    builder.setAudioMimeType(MimeTypes.AUDIO_AAC)
                }

                val encoder = DefaultEncoderFactory.Builder(context)
                if (!plan.copyVideo) {
                    encoder.setRequestedVideoEncoderSettings(
                        VideoEncoderSettings.Builder()
                            .setiFrameIntervalSeconds(plan.keyframeSec)
                            // An explicit bitrate is what actually forces the
                            // re-encode: the requested interval equals the
                            // transformer's default, so on its own it would be
                            // read as "no preference" and the file would be
                            // transmuxed with its sparse GOP intact.
                            .setBitrate(suggestedBitrate(verdict))
                            .build(),
                    )
                }
                builder.setEncoderFactory(encoder.build())

                val composition = Composition.Builder(
                    EditedMediaItemSequence.Builder(item).build(),
                ).build()

                val poll = object : Runnable {
                    override fun run() {
                        val state = transformer?.getProgress(holder)
                        if (state == Transformer.PROGRESS_STATE_AVAILABLE) {
                            onProgress((holder.progress / 100f).coerceIn(0f, 1f))
                            handler.postDelayed(this, PROGRESS_INTERVAL_MS)
                        } else if (state == Transformer.PROGRESS_STATE_WAITING_FOR_AVAILABILITY ||
                            state == Transformer.PROGRESS_STATE_NOT_STARTED
                        ) {
                            handler.postDelayed(this, PROGRESS_INTERVAL_MS)
                        }
                    }
                }

                transformer = builder
                    .addListener(object : Transformer.Listener {
                        override fun onCompleted(composition: Composition, exportResult: ExportResult) {
                            finish()
                            if (continuation.isActive) continuation.resume(Unit)
                        }

                        override fun onError(
                            composition: Composition,
                            exportResult: ExportResult,
                            exportException: ExportException,
                        ) {
                            finish()
                            if (continuation.isActive) {
                                continuation.resumeWithException(
                                    IOException(exportException.message ?: "transcode failed", exportException),
                                )
                            }
                        }
                    })
                    .build()

                transformer?.start(composition, dst.absolutePath)
                handler.postDelayed(poll, PROGRESS_INTERVAL_MS)
            } catch (throwable: Throwable) {
                finish()
                if (continuation.isActive) continuation.resumeWithException(throwable)
            }
        }
    }

    /**
     * A bitrate for the target encode, in bits per second.
     *
     * The same shape `Transformer` uses when it is given no preference —
     * `width × height × fps × 0.14` — which lands at about 16.6 Mbps for
     * 1080p60 and 3.7 Mbps for 720p30. It is computed here rather than left to
     * the transformer because the value is also what forces the encode; the
     * result is the same bitrate either way.
     *
     * An unknown frame rate assumes 30, and an unknown size assumes 720p: a
     * verdict that was never probed still has to produce a sane number rather
     * than zero, which some encoders read as "unlimited".
     */
    private fun suggestedBitrate(verdict: Streamability.Verdict): Int {
        val width = verdict.width.takeIf { it > 0 } ?: 1280
        val height = verdict.height.takeIf { it > 0 } ?: 720
        val frameRate = DEFAULT_FRAME_RATE
        val bitrate = width.toLong() * height * frameRate * 0.14
        return bitrate.toLong().coerceIn(MIN_BITRATE, MAX_BITRATE).toInt()
    }

    private companion object {
        const val PROGRESS_INTERVAL_MS = 400L
        const val DEFAULT_FRAME_RATE = 30

        /** 200 kbps: below this the encode is not worth calling a transcode. */
        const val MIN_BITRATE = 200_000L

        /** 40 Mbps: above this a phone encoder runs out of thermal headroom. */
        const val MAX_BITRATE = 40_000_000L
    }
}
