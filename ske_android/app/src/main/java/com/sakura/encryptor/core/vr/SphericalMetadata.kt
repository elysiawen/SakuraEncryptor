package com.sakura.encryptor.core.vr

import java.io.File
import java.io.RandomAccessFile

/**
 * What a video says about its projection, stereo layout and starting direction.
 *
 * The Android side of `ske_desktop/src/main/spherical.js`, with the same two
 * spellings of the same fact:
 *
 *  - ISO-BMFF (MP4/MOV): the `sv3d` box, holding `proj` (with `prhd` for the
 *    pose and `equi`/`cbmp` for the projection), plus `st3d` for the stereo
 *    layout. This is "Spherical Video V2" and it is what phones, VR180 cameras
 *    and most stitchers write.
 *  - The older Google XMP blob ("Spherical Video V1"), carried in a `uuid` box
 *    and readable as plain XML.
 *
 * ExoPlayer does not surface either of these, and reading them matters: a file
 * that says "side by side" but is played as one panorama puts the seam between
 * the eyes in the middle of the view, which reads as "the app opens at the wrong
 * angle" rather than as a missing probe.
 */
data class SphericalInfo(
    val projection: Projection = Projection.EQUIRECT_360,
    /** True when the file actually named a projection rather than defaulting. */
    val projectionDeclared: Boolean = false,
    val stereo: VrLayout = VrLayout.MONO,
    val eye: VrEye = VrEye.LEFT,
    /** Heading, elevation and roll the stitcher wrote, in degrees. */
    val pose: SphericalPose? = null,
    /** How the answer was found, for the settings sheet to report back. */
    val source: Source = Source.NONE,
) {
    enum class Source { NONE, BOXES, XMP }

    val isEmpty: Boolean
        get() = !projectionDeclared && stereo == VrLayout.MONO && pose == null
}

/** The pose a stitcher wrote: the direction the recording asks to be opened at. */
data class SphericalPose(
    val yawDegrees: Float,
    val pitchDegrees: Float,
    val rollDegrees: Float,
)

/** Boxes whose payload is more boxes, so the walk can descend into them. */
private val CONTAINERS = setOf(
    "moov", "trak", "mdia", "minf", "stbl", "udta", "meta", "edts",
    "mvex", "moof", "traf", "sv3d", "proj",
)

private fun ByteArray.uint32Be(offset: Int): Long =
    ((this[offset].toLong() and 0xFF) shl 24) or
        ((this[offset + 1].toLong() and 0xFF) shl 16) or
        ((this[offset + 2].toLong() and 0xFF) shl 8) or
        (this[offset + 3].toLong() and 0xFF)

private fun ByteArray.int32Be(offset: Int): Int =
    ((this[offset].toInt() and 0xFF) shl 24) or
        ((this[offset + 1].toInt() and 0xFF) shl 16) or
        ((this[offset + 2].toInt() and 0xFF) shl 8) or
        (this[offset + 3].toInt() and 0xFF)

private fun ByteArray.boxType(offset: Int): String =
    String(this, offset, 4, Charsets.ISO_8859_1)

/** One box: its type and the range of its payload. */
private data class Box(val type: String, val body: Int, val end: Int)

/**
 * Walk ISO-BMFF boxes, descending into containers.
 *
 * Iterative rather than recursive so a malformed file cannot blow the stack; the
 * depth limit is the same eight levels the desktop parser uses.
 */
private fun walkBoxes(buffer: ByteArray): List<Box> {
    val found = ArrayList<Box>()
    // Stack of (start, end, depth) ranges still to be walked.
    val pending = ArrayDeque<Triple<Int, Int, Int>>()
    pending.addLast(Triple(0, buffer.size, 0))

    while (pending.isNotEmpty()) {
        val (start, rangeEnd, depth) = pending.removeLast()
        if (depth > 8) continue
        var offset = start
        while (offset + 8 <= rangeEnd) {
            var size = buffer.uint32Be(offset)
            val type = buffer.boxType(offset + 4)
            var header = 8
            if (size == 1L) {
                if (offset + 16 > rangeEnd) break
                size = buffer.uint32Be(offset + 8) * (1L shl 32) + buffer.uint32Be(offset + 12)
                header = 16
            } else if (size == 0L) {
                size = (rangeEnd - offset).toLong()
            }
            if (size < header || offset + size > rangeEnd) break

            val body = offset + header
            val bodyEnd = (offset + size).toInt()
            found.add(Box(type, body, bodyEnd))

            if (type in CONTAINERS) {
                // `meta` is a FullBox: its children start after version/flags.
                val inner = if (type == "meta") body + 4 else body
                pending.addLast(Triple(inner, bodyEnd, depth + 1))
            }
            offset = bodyEnd
        }
    }
    return found
}

/** Read a `Spherical:` field from the V1 XMP, as an element or an attribute. */
private fun xmpField(text: String, name: String): String {
    val element = Regex("<Spherical:$name>\\s*([^<]+?)\\s*</Spherical:$name>", RegexOption.IGNORE_CASE)
    val attribute = Regex("Spherical:$name\\s*=\\s*[\"']([^\"']+)[\"']", RegexOption.IGNORE_CASE)
    return (element.find(text) ?: attribute.find(text))?.groupValues?.get(1)?.trim().orEmpty()
}

private fun xmpNumber(text: String, name: String): Float? =
    xmpField(text, name).toFloatOrNull()

/**
 * Everything a `moov` box claims about the stream's projection.
 *
 * Never throws: a buffer that is not a movie, or a movie with no spherical
 * metadata, both answer an empty [SphericalInfo].
 */
fun parseSphericalMetadata(buffer: ByteArray?): SphericalInfo {
    if (buffer == null || buffer.size < 8) return SphericalInfo()

    var projection: Projection? = null
    var stereo = VrLayout.MONO
    var eye = VrEye.LEFT
    var pose: SphericalPose? = null
    var source = SphericalInfo.Source.NONE

    for (box in walkBoxes(buffer)) {
        when (box.type) {
            "st3d" -> if (box.end - box.body >= 5) {
                // FullBox header, then one byte of mode.
                when (buffer[box.body + 4].toInt() and 0xFF) {
                    1 -> stereo = VrLayout.TOP_BOTTOM
                    2 -> stereo = VrLayout.SIDE_BY_SIDE
                    3 -> {
                        stereo = VrLayout.SIDE_BY_SIDE
                        eye = VrEye.RIGHT
                    }
                }
                if (stereo != VrLayout.MONO) source = SphericalInfo.Source.BOXES
            }

            "equi" -> {
                projection = Projection.EQUIRECT_360
                source = SphericalInfo.Source.BOXES
            }

            "cbmp" -> {
                projection = Projection.CUBEMAP
                source = SphericalInfo.Source.BOXES
            }

            "prhd" -> if (box.end - box.body >= 16) {
                // version/flags, then yaw, pitch and roll as 16.16 degrees.
                pose = SphericalPose(
                    yawDegrees = buffer.int32Be(box.body + 4) / 65536f,
                    pitchDegrees = buffer.int32Be(box.body + 8) / 65536f,
                    rollDegrees = buffer.int32Be(box.body + 12) / 65536f,
                )
                source = SphericalInfo.Source.BOXES
            }
        }
    }

    // The V1 blob is plain XML inside a `uuid` box, so it reads as text.
    val text = String(buffer, Charsets.ISO_8859_1)
    if (text.contains("Spherical:")) {
        if (projection == null) {
            val declared = xmpField(text, "ProjectionType").lowercase()
            projection = when {
                declared.contains("equirect") -> Projection.EQUIRECT_360
                declared.contains("cubemap") -> Projection.CUBEMAP
                else -> null
            }
            if (projection != null) source = SphericalInfo.Source.XMP
        }
        if (stereo == VrLayout.MONO) {
            val declared = xmpField(text, "StereoMode").lowercase()
            stereo = when {
                declared.contains("side") || declared.contains("left-right") ->
                    VrLayout.SIDE_BY_SIDE
                declared.contains("top") || declared.contains("over") ->
                    VrLayout.TOP_BOTTOM
                else -> VrLayout.MONO
            }
            if (stereo != VrLayout.MONO) source = SphericalInfo.Source.XMP
        }
        if (pose == null) {
            val yaw = xmpNumber(text, "InitialViewHeadingDegrees")
            val pitch = xmpNumber(text, "InitialViewPitchDegrees")
            val roll = xmpNumber(text, "InitialViewRollDegrees")
            if (yaw != null || pitch != null || roll != null) {
                pose = SphericalPose(yaw ?: 0f, pitch ?: 0f, roll ?: 0f)
                if (source == SphericalInfo.Source.NONE) source = SphericalInfo.Source.XMP
            }
        }
    }

    return SphericalInfo(
        projection = projection ?: Projection.EQUIRECT_360,
        projectionDeclared = projection != null,
        stereo = stereo,
        eye = eye,
        pose = pose,
        source = source,
    )
}

/**
 * Read the `moov` box of a local file.
 *
 * Only the box headers are read while walking, so a 700 MB recording costs a few
 * dozen bytes per top-level box plus whatever the index itself weighs. A file
 * that keeps its index at the end is walked through the media data's size, which
 * is one seek; nothing here reads the video itself.
 *
 * @return the box's bytes, or null when the file has no readable `moov` ahead of
 *   a box that claims to run to the end of the file
 */
fun readMoovBox(file: File, maxMoovBytes: Long = 32L * 1024 * 1024): ByteArray? {
    if (!file.isFile) return null
    return try {
        RandomAccessFile(file, "r").use { input ->
            val length = input.length()
            var offset = 0L
            var boxes = 0
            while (offset + 8 <= length && boxes < 64) {
                boxes += 1
                input.seek(offset)
                val header = ByteArray(16)
                val read = input.read(header)
                if (read < 8) return null

                var size = header.uint32Be(0)
                val type = header.boxType(4)
                var headerSize = 8
                if (size == 1L) {
                    if (read < 16) return null
                    size = header.uint32Be(8) * (1L shl 32) + header.uint32Be(12)
                    headerSize = 16
                } else if (size == 0L) {
                    // "To end of file": only a final `mdat` is written that way.
                    return null
                }
                if (size < headerSize) return null

                if (type == "moov") {
                    if (size > maxMoovBytes) return null
                    val body = ByteArray(size.toInt())
                    input.seek(offset)
                    input.readFully(body)
                    return body
                }
                offset += size
            }
            null
        }
    } catch (_: Exception) {
        null
    }
}

/** Probe a local file for spherical metadata, without throwing. */
fun probeSphericalFile(file: File): SphericalInfo =
    try {
        parseSphericalMetadata(readMoovBox(file))
    } catch (_: Exception) {
        SphericalInfo()
    }
