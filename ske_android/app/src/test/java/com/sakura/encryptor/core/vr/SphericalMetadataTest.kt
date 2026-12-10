package com.sakura.encryptor.core.vr

import java.io.ByteArrayOutputStream
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The spherical-metadata parser, checked against hand-built box trees.
 *
 * Ported from the desktop script `scripts/verify-spherical.mjs`: a byte offset
 * wrong by four reads a plausible number out of the wrong field, and the viewer
 * then opens a file at a wrong-but-not-obviously-wrong angle. The parser is pure,
 * so this is cheaper and far more reliable than a real recording.
 */
class SphericalMetadataTest {

    private fun box(type: String, payload: ByteArray = ByteArray(0)): ByteArray {
        val out = ByteArrayOutputStream()
        val size = 8 + payload.size
        out.write(byteArrayOf(
            ((size ushr 24) and 0xFF).toByte(),
            ((size ushr 16) and 0xFF).toByte(),
            ((size ushr 8) and 0xFF).toByte(),
            (size and 0xFF).toByte(),
        ))
        out.write(type.toByteArray(Charsets.ISO_8859_1))
        out.write(payload)
        return out.toByteArray()
    }

    private fun fullBox(type: String, payload: ByteArray = ByteArray(0)): ByteArray =
        box(type, byteArrayOf(0, 0, 0, 0) + payload)

    /** 16.16 fixed point degrees, as `prhd` stores them. */
    private fun degrees(value: Float): ByteArray {
        val fixed = (value * 65536f).toInt()
        return byteArrayOf(
            ((fixed ushr 24) and 0xFF).toByte(),
            ((fixed ushr 16) and 0xFF).toByte(),
            ((fixed ushr 8) and 0xFF).toByte(),
            (fixed and 0xFF).toByte(),
        )
    }

    private fun concat(vararg parts: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        parts.forEach { out.write(it) }
        return out.toByteArray()
    }

    private fun v2Movie(
        stereoMode: Int = 2,
        yaw: Float = 45.5f,
        pitch: Float = -10f,
        roll: Float = 90f,
    ): ByteArray {
        val prhd = fullBox("prhd", concat(degrees(yaw), degrees(pitch), degrees(roll)))
        val equi = fullBox("equi", ByteArray(16))
        val proj = box("proj", concat(prhd, equi))
        val sv3d = box("sv3d", concat(fullBox("svhd", "stitcher".toByteArray()), proj))
        val st3d = box("st3d", byteArrayOf(0, 0, 0, 0, stereoMode.toByte()))
        val udta = box("udta", concat(st3d, sv3d))
        return box("moov", box("trak", udta))
    }

    @Test
    fun `reads a V2 equirect panorama with a pose and a stereo layout`() {
        val info = parseSphericalMetadata(v2Movie())
        assertEquals(Projection.EQUIRECT_360, info.projection)
        assertTrue(info.projectionDeclared)
        assertEquals(VrLayout.SIDE_BY_SIDE, info.stereo)
        assertEquals(SphericalInfo.Source.BOXES, info.source)
        val pose = info.pose!!
        assertEquals(45.5f, pose.yawDegrees, 0.01f)
        assertEquals(-10f, pose.pitchDegrees, 0.01f)
        assertEquals(90f, pose.rollDegrees, 0.01f)
    }

    @Test
    fun `maps the top-bottom stereo mode`() {
        assertEquals(VrLayout.TOP_BOTTOM, parseSphericalMetadata(v2Movie(stereoMode = 1)).stereo)
    }

    @Test
    fun `a right-eye-first layout is side by side, right eye shown`() {
        val info = parseSphericalMetadata(v2Movie(stereoMode = 3))
        assertEquals(VrLayout.SIDE_BY_SIDE, info.stereo)
        assertEquals(VrEye.RIGHT, info.eye)
    }

    @Test
    fun `reads a cubemap projection`() {
        val proj = box("proj", fullBox("cbmp", ByteArray(4)))
        val moov = box("moov", box("trak", box("udta", box("sv3d", proj))))
        assertEquals(Projection.CUBEMAP, parseSphericalMetadata(moov).projection)
    }

    @Test
    fun `reads a V1 XMP blob`() {
        val xml = """
            <rdf:Description>
              <Spherical:ProjectionType>equirectangular</Spherical:ProjectionType>
              <Spherical:StereoMode>top-bottom</Spherical:StereoMode>
              <Spherical:InitialViewHeadingDegrees>30</Spherical:InitialViewHeadingDegrees>
              <Spherical:InitialViewPitchDegrees>-5</Spherical:InitialViewPitchDegrees>
            </rdf:Description>
        """.trimIndent()
        val moov = box("moov", box("udta", box("uuid", xml.toByteArray(Charsets.ISO_8859_1))))
        val info = parseSphericalMetadata(moov)
        assertEquals(Projection.EQUIRECT_360, info.projection)
        assertEquals(VrLayout.TOP_BOTTOM, info.stereo)
        assertEquals(30f, info.pose!!.yawDegrees, 0.01f)
        assertEquals(-5f, info.pose!!.pitchDegrees, 0.01f)
    }

    @Test
    fun `reads V1 fields written as attributes`() {
        val xml = "<rdf:Description Spherical:StereoMode=\"side-by-side\" " +
            "Spherical:InitialViewHeadingDegrees=\"120\"/>"
        val moov = box("moov", box("udta", box("uuid", xml.toByteArray(Charsets.ISO_8859_1))))
        val info = parseSphericalMetadata(moov)
        assertEquals(VrLayout.SIDE_BY_SIDE, info.stereo)
        assertEquals(120f, info.pose!!.yawDegrees, 0.01f)
    }

    @Test
    fun `a plain movie with no spherical boxes answers nothing`() {
        val moov = box("moov", box("trak", box("mdia", fullBox("mdhd", ByteArray(16)))))
        val info = parseSphericalMetadata(moov)
        assertTrue(info.isEmpty)
        assertNull(info.pose)
        assertTrue(!info.projectionDeclared)
    }

    @Test
    fun `junk and empty buffers answer nothing instead of throwing`() {
        assertTrue(parseSphericalMetadata(ByteArray(0)).isEmpty)
        assertTrue(parseSphericalMetadata("not a movie at all".toByteArray()).isEmpty)
        assertTrue(parseSphericalMetadata(null).isEmpty)
    }

    @Test
    fun `a box that claims to be larger than the buffer is not read past its end`() {
        val truncated = byteArrayOf(0x00, 0x00, 0x10, 0x00, 0x6d, 0x6f, 0x6f, 0x76)
        assertTrue(parseSphericalMetadata(truncated).isEmpty)
    }
}
