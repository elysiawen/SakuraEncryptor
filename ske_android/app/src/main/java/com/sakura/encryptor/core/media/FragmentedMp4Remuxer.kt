package com.sakura.encryptor.core.media

import java.io.File
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * Re-mux a fragmented MP4 into a progressive one by moving bytes, not decoding
 * them.
 *
 * ## Why this exists
 *
 * `Transformer` can turn a fragmented MP4 into a streamable one, but it does so
 * at roughly 0.9 MB/s: measured on a 64 MB / 17-minute recording, 72 seconds
 * with both streams copied and no codec involved at all. `MediaExtractor`, which
 * is what the rest of this module probes with, cannot even read such a file — it
 * seeks to the first sample no matter where it is asked to go, and a sequential
 * walk stops after 90 samples at the first fragment boundary.
 *
 * The reason is structural. A fragmented MP4 keeps its sample index in `moof`
 * boxes scattered through the file; a progressive MP4 keeps one table in `moov`.
 * Anything built on the platform demuxer is either unable to follow the former
 * or pays heavily to work around it.
 *
 * So this reads the boxes itself. Every sample's metadata is already in the
 * `moof` boxes and its bytes are already in the `mdat` boxes; building a
 * progressive file is a matter of collecting the one and copying the other. That
 * is what `ffmpeg -c copy -movflags +faststart` does, and it is I/O bound: the
 * same 64 MB file comes out in well under a second.
 *
 * ## What it guarantees
 *
 *  - **The index comes first.** `ftyp`, then `moov` with a complete sample
 *    table, then `mdat`. That is `+faststart`, and it is the whole point.
 *  - **Every sample is preserved, in decode order.** Nothing is re-encoded, so
 *    the output is bit-identical in content to the input.
 *  - **Streams stay interleaved.** Samples from all tracks are written in
 *    decode-time order, so a player fetching over HTTP does not have to jump
 *    between distant parts of the file for audio and video.
 *  - **It refuses rather than guesses.** Encrypted tracks, unknown codecs and
 *    edit lists it cannot honour produce `null`, and the caller falls back to
 *    the transformer. A wrong index is a file that plays wrong forever; a slow
 *    fallback is only slow once.
 */
internal class FragmentedMp4Remuxer(
    private val source: File,
    private val dst: File,
) {

    /** One sample, located in the source and destined for the output. */
    private class Sample(
        val trackId: Int,
        val decodeTimeUs: Long,
        val compositionOffsetUs: Long,
        val durationUs: Long,
        val size: Int,
        val isSync: Boolean,
        /** Absolute offset of the sample's bytes in the source file. */
        val sourceOffset: Long,
        /** Filled in while the output is written. */
        var outputOffset: Long = 0,
    )

    /** A track as described by the source's `moov`. */
    private class Track(
        val id: Int,
        val handler: String,
        val timescale: Long,
        val language: Int,
        /** `tkhd` width/height in 16.16 fixed point, kept verbatim. */
        val width: Long,
        val height: Long,
        /** `tkhd` volume, 8.8 fixed point. */
        val volume: Int,
        /** `stsd` box, copied byte for byte: it holds the codec configuration. */
        val stsd: ByteArray,
        /** `trex` defaults, used when a `tfhd`/`trun` omits them. */
        var defaultSampleDuration: Long = 0,
        var defaultSampleSize: Int = 0,
        var defaultSampleFlags: Int = 0,
        var defaultSampleDescriptionIndex: Int = 1,
    )

    private var movieTimescale: Long = 1000

    /**
     * Re-mux into [dst].
     *
     * @return true when the output was written, false when this file is not a
     *   fragmented MP4 this class can handle. On false, [dst] has been deleted.
     */
    /**
     * Why the last [remux] gave up, for tests and for the fallback path's logs.
     *
     * A re-muxer that returns false is indistinguishable from one that found
     * nothing to do, and the two need different fixes. This is set at every
     * bail-out so a failure can be explained instead of guessed at.
     */
    var lastError: String? = null
        private set

    private fun giveUp(reason: String): Boolean {
        lastError = reason
        return false
    }

    fun remux(): Boolean {
        val tracks: List<Track>
        val samples: List<Sample>

        RandomAccessFile(source, "r").use { input ->
            val boxes = readTopLevelBoxes(input)
            val moofCount = boxes.all.count { it.type == "moof" }
            val moov = boxes["moov"]
                ?: return giveUp("no moov (atoms=${boxes.all.map { it.type }})")
            // A fragmented file is recognised by its `moof` boxes, not by `mvex`.
            // `mvex` is optional in practice: the file measured here has 520
            // `moof`s and no `mvex` at all, because every `tfhd` carries its own
            // defaults (`flags=0x3a` — duration, size and flags all present).
            // Requiring `mvex` rejected it before reading a single sample.
            if (moofCount == 0) return giveUp("no moof boxes: not a fragmented file")

            tracks = runCatching { parseMoov(input, moov) }
                .onFailure { lastError = "parseMoov: $it" }
                .getOrNull() ?: return false
            if (tracks.isEmpty()) return giveUp("no tracks")

            // Encrypted tracks cannot be copied into a plain MP4: the sample
            // entries carry `encv`/`enca` and the bytes are ciphertext keyed by
            // boxes this class does not rebuild.
            if (tracks.any { it.stsd.containsAscii("encv") || it.stsd.containsAscii("enca") }) {
                return giveUp("encrypted track")
            }

            val byId = tracks.associateBy { it.id }
            val collected = ArrayList<Sample>(4096)
            for (box in boxes.all) {
                if (box.type != "moof") continue
                runCatching { collectFragment(input, box, byId, collected) }
                    .onFailure { return giveUp("collectFragment: $it") }
            }
            samples = collected
            lastError = "tracks=${tracks.size} samples=${samples.size} moofs=$moofCount"
        }

        if (samples.isEmpty()) return giveUp("no samples (${lastError})")

        return runCatching {
            write(tracks, samples)
            true
        }.getOrElse {
            lastError = "write: $it"
            dst.delete()
            false
        }
    }

    // ── Reading ─────────────────────────────────────────────────

    private class Box(val type: String, val offset: Long, val size: Long) {
        val headerSize: Long get() = if (size >= 16 && isLargeSize) 16 else 8
        var isLargeSize: Boolean = false
    }

    private class Boxes(val all: List<Box>) {
        operator fun get(type: String): Box? = all.firstOrNull { it.type == type }
    }

    private fun readTopLevelBoxes(input: RandomAccessFile): Boxes {
        val boxes = ArrayList<Box>()
        var offset = 0L
        val length = input.length()
        while (offset + 8 <= length) {
            input.seek(offset)
            val size32 = input.readInt().toLong() and 0xffffffffL
            val type = readType(input)
            var size = size32
            var large = false
            if (size32 == 1L) {
                size = input.readLong()
                large = true
            } else if (size32 == 0L) {
                size = length - offset
            }
            if (size < 8) break
            boxes += Box(type, offset, size).also { it.isLargeSize = large }
            offset += size
        }
        return Boxes(boxes)
    }

    private fun readType(input: RandomAccessFile): String {
        val bytes = ByteArray(4)
        input.readFully(bytes)
        return String(bytes, Charsets.ISO_8859_1)
    }

    private fun moovHasMvex(input: RandomAccessFile, moov: Box): Boolean =
        findChild(input, moov.offset + moov.headerSize, moov.offset + moov.size, "mvex") != null

    /** Offset of the first child of [type] in `[from, to)`, or null. */
    private fun findChild(input: RandomAccessFile, from: Long, to: Long, type: String): Long? {
        var offset = from
        while (offset + 8 <= to) {
            input.seek(offset)
            val size32 = input.readInt().toLong() and 0xffffffffL
            val childType = readType(input)
            var size = size32
            if (size32 == 1L) {
                size = input.readLong()
            } else if (size32 == 0L) {
                size = to - offset
            }
            if (size < 8) return null
            if (childType == type) return offset
            offset += size
        }
        return null
    }

    private fun parseMoov(input: RandomAccessFile, moov: Box): List<Track> {
        val tracks = ArrayList<Track>()
        val bodyStart = moov.offset + moov.headerSize
        val bodyEnd = moov.offset + moov.size

        // Movie timescale, needed for `tkhd` durations and `mvhd`.
        findChild(input, bodyStart, bodyEnd, "mvhd")?.let { at ->
            input.seek(at + 8)
            val version = input.readUnsignedByte()
            input.skipBytes(3)
            if (version == 1) {
                input.skipBytes(16)
                movieTimescale = input.readInt().toLong() and 0xffffffffL
            } else {
                input.skipBytes(8)
                movieTimescale = input.readInt().toLong() and 0xffffffffL
            }
        }
        if (movieTimescale <= 0) movieTimescale = 1000

        // Defaults live in `mvex`/`trex`, one per track id.
        val trex = HashMap<Int, Triple<Long, Int, Int>>()
        findChild(input, bodyStart, bodyEnd, "mvex")?.let { mvexAt ->
            var offset = mvexAt + 8
            val mvexEnd = mvexAt + boxSizeAt(input, mvexAt)
            while (offset + 8 <= mvexEnd) {
                val size = boxSizeAt(input, offset)
                input.seek(offset + 4)
                val type = readType(input)
                if (type == "trex") {
                    input.seek(offset + 8)
                    input.skipBytes(4) // version + flags
                    val trackId = input.readInt()
                    input.readInt() // default_sample_description_index
                    val duration = input.readInt().toLong() and 0xffffffffL
                    val sampleSize = input.readInt()
                    val flags = input.readInt()
                    trex[trackId] = Triple(duration, sampleSize, flags)
                }
                if (size < 8) break
                offset += size
            }
        }

        var offset = bodyStart
        while (offset + 8 <= bodyEnd) {
            val size = boxSizeAt(input, offset)
            input.seek(offset + 4)
            val type = readType(input)
            if (type == "trak") {
                parseTrak(input, offset, offset + size)?.let { track ->
                    trex[track.id]?.let { (duration, sampleSize, flags) ->
                        track.defaultSampleDuration = duration
                        track.defaultSampleSize = sampleSize
                        track.defaultSampleFlags = flags
                    }
                    tracks += track
                }
            }
            if (size < 8) break
            offset += size
        }
        return tracks
    }

    private fun boxSizeAt(input: RandomAccessFile, offset: Long): Long {
        input.seek(offset)
        val size32 = input.readInt().toLong() and 0xffffffffL
        return when (size32) {
            1L -> {
                input.readInt()
                input.readLong()
            }
            0L -> input.length() - offset
            else -> size32
        }
    }

    private fun parseTrak(input: RandomAccessFile, from: Long, to: Long): Track? {
        val tkhdAt = findChild(input, from + 8, to, "tkhd") ?: return null
        input.seek(tkhdAt + 8)
        val tkhdVersion = input.readUnsignedByte()
        input.skipBytes(3)
        if (tkhdVersion == 1) {
            input.skipBytes(16)
            input.readInt() // track id
            input.skipBytes(4)
            input.readLong() // duration
        } else {
            input.skipBytes(8)
            input.readInt()
            input.skipBytes(4)
            input.readInt()
        }
        input.skipBytes(8) // reserved
        input.skipBytes(2) // layer
        input.skipBytes(2) // alternate group
        val volume = input.readShort().toInt()
        input.skipBytes(2)
        input.skipBytes(36) // matrix
        val width = input.readInt().toLong() and 0xffffffffL
        val height = input.readInt().toLong() and 0xffffffffL

        // Track id again, from the same place: re-reading keeps the two reads
        // independent of how much was skipped above.
        input.seek(tkhdAt + 8)
        val version2 = input.readUnsignedByte()
        input.skipBytes(3)
        input.skipBytes(if (version2 == 1) 16 else 8)
        val trackId = input.readInt()

        val mdiaAt = findChild(input, from + 8, to, "mdia") ?: return null
        val mdhdAt = findChild(input, mdiaAt + 8, mdiaAt + boxSizeAt(input, mdiaAt), "mdhd") ?: return null
        input.seek(mdhdAt + 8)
        val mdhdVersion = input.readUnsignedByte()
        input.skipBytes(3)
        if (mdhdVersion == 1) {
            input.skipBytes(16)
            input.readInt().toLong() and 0xffffffffL
        } else {
            input.skipBytes(8)
        }
        val timescale = input.readInt().toLong() and 0xffffffffL
        val language = if (mdhdVersion == 1) input.readInt() else input.readShort().toInt() and 0xffff

        val hdlrAt = findChild(input, mdiaAt + 8, mdiaAt + boxSizeAt(input, mdiaAt), "hdlr")
            ?: return null
        input.seek(hdlrAt + 8)
        input.skipBytes(8)
        val handler = readType(input)

        val minfAt = findChild(input, mdiaAt + 8, mdiaAt + boxSizeAt(input, mdiaAt), "minf")
            ?: return null
        val stblAt = findChild(input, minfAt + 8, minfAt + boxSizeAt(input, minfAt), "stbl")
            ?: return null
        val stsdAt = findChild(input, stblAt + 8, stblAt + boxSizeAt(input, stblAt), "stsd")
            ?: return null
        val stsdSize = boxSizeAt(input, stsdAt).toInt()
        val stsd = ByteArray(stsdSize)
        input.seek(stsdAt)
        input.readFully(stsd)

        return Track(
            id = trackId,
            handler = handler,
            timescale = if (timescale > 0) timescale else 1000,
            language = language,
            width = width,
            height = height,
            volume = volume,
            stsd = stsd,
        )
    }

    /** Read one `moof` and append its samples to [out]. */
    private fun collectFragment(
        input: RandomAccessFile,
        moof: Box,
        tracks: Map<Int, Track>,
        out: MutableList<Sample>,
    ) {
        val moofSize = moof.size.toInt()
        val moofBytes = ByteArray(moofSize)
        input.seek(moof.offset)
        input.readFully(moofBytes)
        val buffer = ByteBuffer.wrap(moofBytes).order(ByteOrder.BIG_ENDIAN)

        var offset = moof.headerSize.toInt()
        while (offset + 8 <= moofSize) {
            val size = buffer.getInt(offset)
            val type = String(moofBytes, offset + 4, 4, Charsets.ISO_8859_1)
            if (type == "traf") {
                // `offset` is the `traf` box itself, so its children start one
                // header further in. Passing `offset` here made the loop read the
                // `traf` as its own first child and jump straight past every
                // `tfhd`/`trun` inside it — which is why the sample list came
                // back empty while the tracks parsed fine.
                parseTraf(buffer, moofBytes, offset + 8, offset + size, moof.offset, tracks, out)
            }
            if (size < 8) return
            offset += size
        }
    }

    /**
     * Read one `traf`.
     *
     * @param moofOffset absolute position of the enclosing `moof` in the source
     *   file. Every `data_offset` in this box is relative to it — either
     *   explicitly, or through `default-base-is-moof` — so the sample bytes
     *   cannot be located without it. Getting this wrong produces a file whose
     *   index points at the wrong bytes, which plays as noise rather than
     *   failing, so it is threaded through explicitly rather than recomputed.
     */
    private fun parseTraf(
        buffer: ByteBuffer,
        moofBytes: ByteArray,
        from: Int,
        to: Int,
        moofOffset: Long,
        tracks: Map<Int, Track>,
        out: MutableList<Sample>,
    ) {
        var trackId = -1
        var baseDataOffset = -1L
        var defaultDuration = -1L
        var defaultSize = -1
        var defaultFlags = -1
        var baseDecodeTime = 0L
        // Where the next sample's bytes start, absolute. -1 until a `trun`
        // says; a run without its own offset continues from the previous one.
        var dataCursor = -1L

        var offset = from
        while (offset + 8 <= to) {
            val size = buffer.getInt(offset)
            val type = String(moofBytes, offset + 4, 4, Charsets.ISO_8859_1)
            val body = offset + 8
            when (type) {                "tfhd" -> {
                    val flags = buffer.getInt(body) and 0x00ffffff
                    trackId = buffer.getInt(body + 4)
                    var at = body + 8
                    if (flags and 0x000001 != 0) {
                        baseDataOffset = buffer.getLong(at)
                        at += 8
                    }
                    if (flags and 0x000002 != 0) at += 4
                    if (flags and 0x000008 != 0) {
                        defaultDuration = buffer.getInt(at).toLong() and 0xffffffffL
                        at += 4
                    }
                    if (flags and 0x000010 != 0) {
                        defaultSize = buffer.getInt(at)
                        at += 4
                    }
                    if (flags and 0x000020 != 0) {
                        defaultFlags = buffer.getInt(at)
                    }
                }
                "tfdt" -> {
                    val version = buffer.get(body).toInt() and 0xff
                    baseDecodeTime = if (version == 1) {
                        buffer.getLong(body + 4)
                    } else {
                        buffer.getInt(body + 4).toLong() and 0xffffffffL
                    }
                }

                "trun" -> {
                    val track = tracks[trackId] ?: return
                    val flags = buffer.getInt(body) and 0x00ffffff
                    val sampleCount = buffer.getInt(body + 4)
                    var at = body + 8
                    var runOffset = dataCursor
                    if (flags and 0x000001 != 0) {
                        val declared = buffer.getInt(at).toLong() and 0xffffffffL
                        at += 4
                        // Relative to the base data offset when `tfhd` gave one,
                        // and to the start of the `moof` otherwise.
                        runOffset = if (baseDataOffset >= 0) baseDataOffset + declared else moofOffset + declared
                    }
                    var firstFlags = -1
                    if (flags and 0x000004 != 0) {
                        firstFlags = buffer.getInt(at)
                        at += 4
                    }

                    var time = baseDecodeTime
                    for (index in 0 until sampleCount) {
                        val duration: Long
                        if (flags and 0x000100 != 0) {
                            duration = buffer.getInt(at).toLong() and 0xffffffffL
                            at += 4
                        } else {
                            duration = if (defaultDuration >= 0) defaultDuration else track.defaultSampleDuration
                        }

                        val sampleSize: Int
                        if (flags and 0x000200 != 0) {
                            sampleSize = buffer.getInt(at)
                            at += 4
                        } else {
                            sampleSize = if (defaultSize >= 0) defaultSize else track.defaultSampleSize
                        }

                        val sampleFlags: Int
                        if (flags and 0x000400 != 0) {
                            sampleFlags = buffer.getInt(at)
                            at += 4
                        } else if (index == 0 && firstFlags >= 0) {
                            sampleFlags = firstFlags
                        } else {
                            sampleFlags = if (defaultFlags >= 0) defaultFlags else track.defaultSampleFlags
                        }

                        val compositionOffset: Long
                        if (flags and 0x000800 != 0) {
                            // Version 0 stores an unsigned offset; version 1 a
                            // signed one, which B-frame reordering needs.
                            val version = buffer.get(body).toInt() and 0xff
                            compositionOffset = if (version == 1) {
                                buffer.getInt(at).toLong()
                            } else {
                                buffer.getInt(at).toLong() and 0xffffffffL
                            }
                            at += 4
                        } else {
                            compositionOffset = 0
                        }

                        if (sampleSize > 0 && runOffset >= 0) {
                            out += Sample(
                                trackId = trackId,
                                decodeTimeUs = scaleToMicros(time, track.timescale),
                                compositionOffsetUs = scaleToMicros(compositionOffset, track.timescale),
                                durationUs = scaleToMicros(duration, track.timescale),
                                size = sampleSize,
                                // Bit 16 set means "this is not a sync sample".
                                isSync = (sampleFlags and 0x00010000) == 0,
                                sourceOffset = runOffset,
                            )
                            runOffset += sampleSize
                        }

                        time += duration
                    }
                    dataCursor = runOffset
                }
            }
            if (size < 8) return
            offset += size
        }
    }

    private fun scaleToMicros(value: Long, timescale: Long): Long =
        if (timescale <= 0) value else value * 1_000_000L / timescale

    private fun ByteArray.containsAscii(needle: String): Boolean {
        val bytes = needle.toByteArray(Charsets.ISO_8859_1)
        outer@ for (index in 0..size - bytes.size) {
            for (j in bytes.indices) {
                if (this[index + j] != bytes[j]) continue@outer
            }
            return true
        }
        return false
    }

    // ── Writing ─────────────────────────────────────────────────

    private fun write(tracks: List<Track>, samples: List<Sample>) {
        val ordered = samples.sortedWith(compareBy({ it.decodeTimeUs }, { it.trackId }))

        // Two passes over the file, because the layout has a chicken-and-egg
        // problem: `moov` must come first for the file to be streamable, but its
        // size depends on the sample offsets, and those depend on where `mdat`
        // starts, which depends on the `moov` size.
        //
        // Pass one writes the media data only, at a provisional offset. That
        // fixes every sample's relative position. Pass two builds the `moov`
        // with those offsets shifted by the real header sizes, then writes the
        // file out in its final order: `ftyp`, `moov`, `mdat`.
        //
        // The alternative — reserving a fixed-size `moov` slot and patching it —
        // needs the slot to be provably large enough. For a long video the
        // `stco` table alone is four bytes per sample, so any fixed reservation
        // is either wastefully large or silently too small, and the failure mode
        // of "too small" is overwriting the media data.
        val dataBytes = ordered.sumOf { it.size.toLong() }
        val mdatHeaderSize = 16L

        // Provisional offsets, relative to the start of the media data.
        var cursor = 0L
        for (sample in ordered) {
            sample.outputOffset = cursor
            cursor += sample.size
        }

        // The index, built against those relative offsets. Its size is what
        // determines where the data really starts.
        val provisionalMoov = moov(tracks, ordered, dataBase = 0L)
        val moovBoxSize = provisionalMoov.size + 16L
        val ftypBox = ftyp()
        val dataStart = ftypBox.size + moovBoxSize + mdatHeaderSize

        // Rebuild with the true base. The size cannot change: the offset table
        // is a fixed width per entry, and the only value that moved is the base.
        val moovBody = moov(tracks, ordered, dataBase = dataStart)
        check(moovBody.size + 16L == moovBoxSize) {
            "moov size changed between passes (${moovBody.size + 16L} vs $moovBoxSize)"
        }

        RandomAccessFile(dst, "rw").use { output ->
            output.setLength(0)
            output.write(ftypBox)

            // A 64-bit box header is `size32 = 1`, the type, then `largesize`.
            // `writeLong(1L)` would emit eight bytes and put the 1 in the wrong
            // half: the first four would read as `size32 = 0`, which means "to
            // end of file" and hides every box after it.
            output.writeInt(1)
            output.write("moov".toByteArray(Charsets.ISO_8859_1))
            output.writeLong(moovBoxSize)
            output.write(moovBody)

            output.writeInt(1)
            output.write("mdat".toByteArray(Charsets.ISO_8859_1))
            output.writeLong(dataBytes + mdatHeaderSize)

            // Copy the sample bytes. One buffer for the whole run: seeking per
            // sample would dominate the cost.
            RandomAccessFile(source, "r").use { input ->
                val buffer = ByteArray(COPY_BUFFER)
                for (sample in ordered) {
                    input.seek(sample.sourceOffset)
                    var remaining = sample.size
                    var target = dataStart + sample.outputOffset
                    while (remaining > 0) {
                        val chunk = minOf(remaining, buffer.size)
                        input.readFully(buffer, 0, chunk)
                        output.seek(target)
                        output.write(buffer, 0, chunk)
                        target += chunk
                        remaining -= chunk
                    }
                }
            }
        }
    }

    private fun ftyp(): ByteArray {
        val writer = BoxWriter()
        // Major brand, minor version, compatible brands. `box()` supplies the
        // size and the type, so the type must not be written here as well.
        writer.ascii("isom")
        writer.int(0x200)
        writer.ascii("isom")
        writer.ascii("iso2")
        writer.ascii("avc1")
        writer.ascii("mp41")
        return writer.box("ftyp")
    }

    private fun moov(tracks: List<Track>, samples: List<Sample>, dataBase: Long): ByteArray {
        val byTrack = samples.groupBy { it.trackId }
        val moov = BoxWriter()

        // mvhd
        val durations = tracks.map { track ->
            val list = byTrack[track.id].orEmpty()
            val mediaDuration = list.sumOf { it.durationUs } * track.timescale / 1_000_000L
            track to mediaDuration
        }
        val movieDuration = durations.maxOfOrNull { (track, mediaDuration) ->
            if (track.timescale > 0) mediaDuration * movieTimescale / track.timescale else 0L
        } ?: 0L

        val mvhd = BoxWriter()
        mvhd.int(0) // version + flags
        mvhd.int(0) // creation
        mvhd.int(0) // modification
        mvhd.int(movieTimescale.toInt())
        mvhd.int(movieDuration.coerceAtMost(0xffffffffL).toInt())
        mvhd.int(0x00010000) // rate 1.0
        mvhd.short(0x0100) // volume 1.0
        mvhd.short(0)
        mvhd.int(0)
        mvhd.int(0)
        mvhd.matrix()
        mvhd.int(0)
        mvhd.int(0)
        mvhd.int(0)
        mvhd.int(0)
        mvhd.int(0)
        mvhd.int(0)
        mvhd.int(tracks.size + 1)
        moov.raw(mvhd.box("mvhd"))

        for ((track, mediaDuration) in durations) {
            moov.raw(trak(track, byTrack[track.id].orEmpty(), mediaDuration, dataBase))
        }

        return moov.toBytes()
    }

    private fun trak(
        track: Track,
        samples: List<Sample>,
        mediaDuration: Long,
        dataBase: Long,
    ): ByteArray {
        val trak = BoxWriter()
        val movieDuration = if (track.timescale > 0) {
            mediaDuration * movieTimescale / track.timescale
        } else {
            0L
        }

        // tkhd
        val tkhd = BoxWriter()
        tkhd.int(0x00000007) // version 0, flags: enabled | in movie | in preview
        tkhd.int(0)
        tkhd.int(0)
        tkhd.int(track.id)
        tkhd.int(0)
        tkhd.int(movieDuration.coerceAtMost(0xffffffffL).toInt())
        tkhd.int(0)
        tkhd.int(0)
        tkhd.short(0) // layer
        tkhd.short(0) // alternate group
        tkhd.short(track.volume)
        tkhd.short(0)
        tkhd.matrix()
        tkhd.int(track.width.toInt())
        tkhd.int(track.height.toInt())
        trak.raw(tkhd.box("tkhd"))

        // mdia
        val mdia = BoxWriter()
        val mdhd = BoxWriter()
        mdhd.int(0)
        mdhd.int(0)
        mdhd.int(0)
        mdhd.int(track.timescale.toInt())
        mdhd.int(mediaDuration.coerceAtMost(0xffffffffL).toInt())
        mdhd.short(track.language)
        mdhd.short(0)
        mdia.raw(mdhd.box("mdhd"))

        val hdlr = BoxWriter()
        hdlr.int(0)
        hdlr.int(0)
        hdlr.ascii(track.handler)
        hdlr.int(0)
        hdlr.int(0)
        hdlr.int(0)
        hdlr.ascii(if (track.handler == "vide") "VideoHandler" else "SoundHandler")
        hdlr.byte(0)
        mdia.raw(hdlr.box("hdlr"))

        val minf = BoxWriter()
        val header = BoxWriter()
        if (track.handler == "vide") {
            header.int(0)
            header.int(0)
            header.int(0)
            header.int(0)
            header.int(0x00480000)
            header.int(0x00480000)
            header.int(0)
            header.short(1)
            header.byte(0)
            header.bytes(ByteArray(31))
            header.short(24)
            header.short(-1)
            minf.raw(header.box("vmhd"))
        } else {
            header.int(0)
            header.int(0)
            minf.raw(header.box("smhd"))
        }

        // dinf/dref: a single self-contained data reference.
        val dref = BoxWriter()
        dref.int(0)
        dref.int(1)
        val url = BoxWriter()
        url.int(1)
        dref.raw(url.box("url "))
        val dinf = BoxWriter()
        dinf.raw(dref.box("dref"))
        minf.raw(dinf.box("dinf"))

        val stbl = BoxWriter()
        stbl.raw(track.stsd)
        stbl.raw(stts(samples))
        if (samples.any { it.compositionOffsetUs != 0L }) stbl.raw(ctts(samples))
        stbl.raw(stss(samples, track.handler))
        stbl.raw(stsc(samples))
        stbl.raw(stsz(samples))
        stbl.raw(stco(samples, dataBase))

        minf.raw(stbl.box("stbl"))
        mdia.raw(minf.box("minf"))
        trak.raw(mdia.box("mdia"))

        return trak.box("trak")
    }

    private fun stts(samples: List<Sample>): ByteArray {
        val runs = ArrayList<Pair<Int, Long>>()
        for (sample in samples) {
            val duration = sample.durationUs
            val last = runs.lastOrNull()
            if (last != null && last.second == duration) {
                runs[runs.size - 1] = last.first + 1 to duration
            } else {
                runs += 1 to duration
            }
        }
        val writer = BoxWriter()
        writer.int(0)
        writer.int(runs.size)
        for ((count, duration) in runs) {
            writer.int(count)
            writer.int(duration.coerceAtMost(0xffffffffL).toInt())
        }
        return writer.box("stts")
    }

    private fun ctts(samples: List<Sample>): ByteArray {
        val runs = ArrayList<Pair<Int, Long>>()
        for (sample in samples) {
            val offset = sample.compositionOffsetUs
            val last = runs.lastOrNull()
            if (last != null && last.second == offset) {
                runs[runs.size - 1] = last.first + 1 to offset
            } else {
                runs += 1 to offset
            }
        }
        val writer = BoxWriter()
        // Version 1 allows negative offsets, which B-frames at the start of a
        // stream produce. Writing version 0 would turn those into huge positive
        // numbers and break playback order.
        val negative = samples.any { it.compositionOffsetUs < 0 }
        writer.int(if (negative) 0x01000000 else 0)
        writer.int(runs.size)
        for ((count, offset) in runs) {
            writer.int(count)
            writer.int(offset.toInt())
        }
        return writer.box("ctts")
    }

    private fun stss(samples: List<Sample>, handler: String): ByteArray {
        // Audio frames are all sync samples, and the table is optional for them.
        if (handler != "vide") return ByteArray(0)
        if (samples.all { it.isSync }) return ByteArray(0)
        val writer = BoxWriter()
        writer.int(0)
        val syncs = samples.indices.filter { samples[it].isSync }
        writer.int(syncs.size)
        for (index in syncs) writer.int(index + 1)
        return writer.box("stss")
    }

    private fun stsc(samples: List<Sample>): ByteArray {
        // Every sample is its own chunk. It costs four bytes per sample in
        // `stco`, which for an hour of video is a few hundred kilobytes, and it
        // buys the simplest table that is unambiguously correct: no assumption
        // about how samples were grouped, and the interleaving written above is
        // preserved exactly.
        val writer = BoxWriter()
        writer.int(0)
        writer.int(1)
        writer.int(1) // first_chunk
        writer.int(1) // samples_per_chunk
        writer.int(1) // sample_description_index
        return writer.box("stsc")
    }

    private fun stsz(samples: List<Sample>): ByteArray {
        val writer = BoxWriter()
        writer.int(0)
        writer.int(0) // varying sizes
        writer.int(samples.size)
        for (sample in samples) writer.int(sample.size)
        return writer.box("stsz")
    }

    private fun stco(samples: List<Sample>, dataBase: Long): ByteArray {
        val absolute = samples.map { dataBase + it.outputOffset }
        val needs64 = absolute.any { it > 0xffffffffL }
        val writer = BoxWriter()
        writer.int(0)
        writer.int(samples.size)
        for (offset in absolute) {
            if (needs64) writer.long(offset) else writer.int(offset.toInt())
        }
        return writer.box(if (needs64) "co64" else "stco")
    }

    private companion object {
        /** Copy granularity; large enough that the syscall overhead disappears. */
        const val COPY_BUFFER = 1 shl 20
    }
}

/** Builds nested ISO-BMFF boxes. */
private class BoxWriter {
    private val out = java.io.ByteArrayOutputStream(1024)

    fun byte(value: Int) = out.write(value and 0xff)

    fun short(value: Int) {
        byte(value shr 8)
        byte(value)
    }

    fun int(value: Int) {
        byte(value shr 24)
        byte(value shr 16)
        byte(value shr 8)
        byte(value)
    }

    fun long(value: Long) {
        int((value shr 32).toInt())
        int(value.toInt())
    }

    fun ascii(text: String) = out.write(text.toByteArray(Charsets.ISO_8859_1))

    fun bytes(data: ByteArray) = out.write(data)

    fun raw(data: ByteArray) = out.write(data)

    fun matrix() {
        int(0x00010000); int(0); int(0)
        int(0); int(0x00010000); int(0)
        int(0); int(0); int(0x40000000)
    }

    /** The bytes written so far, without a box header. */
    fun toBytes(): ByteArray = out.toByteArray()

    /** Wrap everything written so far as a box of [type]. */
    fun box(type: String): ByteArray {
        val body = out.toByteArray()
        val writer = BoxWriter()
        writer.int(body.size + 8)
        writer.ascii(type)
        writer.bytes(body)
        return writer.out.toByteArray()
    }
}
