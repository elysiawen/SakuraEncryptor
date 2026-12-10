package com.sakura.encryptor.core.media

/**
 * What a given streamability verdict needs, and nothing more.
 *
 * This mirrors `planTranscode` in `ske_desktop/src/main/transcode.js` and
 * `plan_transcode` in `ske_cli/transcode.py`, rule for rule. Keeping the three
 * in step is the point: a file the desktop client would fix and the phone would
 * not is a bug the user cannot explain, because nothing in the interface says
 * which client is right.
 *
 * Two rules are worth spelling out, because both were learned the hard way:
 *
 *  - **Copy the streams when they are already right.** A file flagged only for
 *    its container usually holds perfectly good H.264; re-encoding it costs
 *    minutes and quality for nothing, while re-muxing takes seconds.
 *  - **A sparse GOP forces a video re-encode even when it was not the reason
 *    the file was flagged.** An MKV with H.264 is flagged for its container and
 *    still has an 8 s GOP; copying the stream would carry that flaw into the
 *    output, and the user would wait through a transcode only to get the same
 *    complaint back.
 */
data class TranscodePlan(
    /** Copy the video stream instead of re-encoding it. */
    val copyVideo: Boolean,
    /** Copy the audio stream instead of re-encoding it. */
    val copyAudio: Boolean,
    /** The source has no audio track: do not invent one. */
    val dropAudio: Boolean,
    /**
     * Keyframe interval to force, in seconds. `0` means "leave the encoder's
     * default alone", which only happens when the video is being copied.
     */
    val keyframeSec: Float,
    /**
     * The source is a fragmented MP4, so a re-mux is all it needs.
     *
     * Reported rather than acted on separately: the muxer used on Android
     * always writes a streamable layout, so the re-mux happens as a side effect
     * of copying every frame. The flag stays in the plan because it is what
     * explains the difference between a two-second job and a twenty-minute one.
     */
    val unfragment: Boolean,
) {
    /**
     * Nothing is re-encoded: every stream is copied or dropped, so the job is a
     * re-mux and takes seconds even on a feature-length file.
     *
     * The distinction is the one the user feels. A fragmented MP4 of a
     * two-hour film copies in a few seconds; the same film with a sparse GOP
     * re-encodes for half an hour. Both are "transcode" in the interface, so
     * this is what tells the two apart.
     */
    val isPassthrough: Boolean
        get() = copyVideo && (copyAudio || dropAudio)

    companion object {
        /**
         * Decide what to copy and what to re-encode.
         *
         * @param verdict from [Streamability.inspect]. A verdict that was never
         *   probed yields a conservative plan: re-encode both streams, because
         *   the codecs are unknown and copying an unknown codec is how a
         *   "transcoded" file ends up still unplayable.
         */
        fun of(verdict: Streamability.Verdict?): TranscodePlan {
            val video = verdict?.videoCodec?.lowercase().orEmpty()
            val audio = verdict?.audioCodec?.lowercase().orEmpty()

            // The target is always MP4 here, so a WebM-only codec such as
            // Vorbis has to be re-encoded even though Chromium plays it fine
            // inside WebM.
            var copyVideo = video.isNotEmpty() && video in Streamability.mp4VideoCodecs
            val copyAudio = audio.isNotEmpty() && audio in Streamability.mp4AudioCodecs

            // Re-encode the video whenever its keyframe spacing is a problem —
            // not only when that was the reason the file was flagged.
            val sparseGop = verdict != null &&
                verdict.gopKnown &&
                verdict.gopSec > Streamability.MAX_SEEK_GOP_SEC
            if (sparseGop) copyVideo = false

            return TranscodePlan(
                copyVideo = copyVideo,
                copyAudio = copyAudio,
                // No audio track at all: do not invent one.
                dropAudio = audio.isEmpty(),
                // Force a dense GOP whenever the video is re-encoded, so the
                // output seeks well even if the encoder's default is coarse.
                keyframeSec = if (copyVideo) 0f else 1f,
                unfragment = verdict?.fragmented == true,
            )
        }
    }
}
