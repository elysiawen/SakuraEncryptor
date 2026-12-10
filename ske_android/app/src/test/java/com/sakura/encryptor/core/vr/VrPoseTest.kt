package com.sakura.encryptor.core.vr

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.asin
import kotlin.math.cos
import kotlin.math.sin
import kotlin.math.tan
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The projection rules, checked against a picture whose orientation is known.
 *
 * Ported from the desktop harness (`scripts/verify-vr-pose.cjs`), because the two
 * clients have to agree: the same pose must put the same point of the frame under
 * the same pixel. Four markers sit at known longitudes and latitudes; a pose is
 * applied, each marker's screen position is computed, and its quadrant is the
 * assertion.
 */
class VrPoseTest {

    private val aspect = 800f / 450f
    private val tanHalf = tan(VrPose.DEFAULT_FOV * PI.toFloat() / 360f)

    /** Directions of the four markers, at ±30° on each axis. */
    private val markers = mapOf(
        "N" to directionFor(0f, 30f),
        "S" to directionFor(0f, -30f),
        "W" to directionFor(-30f, 0f),
        "E" to directionFor(30f, 0f),
    )

    /**
     * The frame's direction for a longitude/latitude in degrees, which is the
     * inverse of [equirectUv] for the 360° projection.
     */
    private fun directionFor(lonDeg: Float, latDeg: Float): FloatArray {
        val lon = lonDeg * PI.toFloat() / 180f
        val lat = latDeg * PI.toFloat() / 180f
        return floatArrayOf(
            sin(lon) * cos(lat),
            sin(lat),
            -cos(lon) * cos(lat),
        )
    }

    /** Screen position of a world direction, in fractions of the view (0..1). */
    private fun screenOf(pose: VrPose, direction: FloatArray): Pair<Float, Float>? {
        val matrix = pose.orientation()
        // The matrix is orthonormal (mirroring included), so its transpose is its
        // inverse: this is the camera-space ray that samples [direction].
        // Column-major: matrix[row * 3 + col] is row `row`, column `col` of the
        // transpose, which is the inverse of an orthonormal matrix.
        val ray = floatArrayOf(
            matrix[0] * direction[0] + matrix[1] * direction[1] + matrix[2] * direction[2],
            matrix[3] * direction[0] + matrix[4] * direction[1] + matrix[5] * direction[2],
            matrix[6] * direction[0] + matrix[7] * direction[1] + matrix[8] * direction[2],
        )
        if (ray[2] >= -1e-4f) return null
        val ndcX = (ray[0] / -ray[2]) / (aspect * tanHalf)
        val ndcY = (ray[1] / -ray[2]) / tanHalf
        if (abs(ndcX) > 4f || abs(ndcY) > 4f) return null
        return Pair((ndcX + 1f) / 2f, (1f - ndcY) / 2f)
    }

    private fun quadrant(pose: VrPose, marker: String): String {
        val point = screenOf(pose, markers.getValue(marker)) ?: return "off"
        val horizontal = when {
            point.first < 0.4f -> "left"
            point.first > 0.6f -> "right"
            else -> "middle"
        }
        val vertical = when {
            point.second < 0.4f -> "up"
            point.second > 0.6f -> "down"
            else -> "middle"
        }
        return "$vertical-$horizontal"
    }

    @Test
    fun `base view puts N up, S down, W left and E right`() {
        val pose = VrPose()
        assertEquals("up-middle", quadrant(pose, "N"))
        assertEquals("down-middle", quadrant(pose, "S"))
        assertEquals("middle-left", quadrant(pose, "W"))
        assertEquals("middle-right", quadrant(pose, "E"))
    }

    @Test
    fun `a quarter turn carries the picture clockwise`() {
        val pose = VrPose().withRotation(90)
        assertEquals("middle-right", quadrant(pose, "N"))
        assertEquals("down-middle", quadrant(pose, "E"))
    }

    @Test
    fun `two quarter turns put N down`() {
        val pose = VrPose().withRotation(180)
        assertEquals("down-middle", quadrant(pose, "N"))
        assertEquals("up-middle", quadrant(pose, "S"))
    }

    @Test
    fun `a horizontal mirror swaps W and E but keeps N up`() {
        val pose = VrPose().copy(mirrorX = true)
        assertEquals("middle-right", quadrant(pose, "W"))
        assertEquals("middle-left", quadrant(pose, "E"))
        assertEquals("up-middle", quadrant(pose, "N"))
    }

    @Test
    fun `dragging a closed square leaves the view where it started`() {
        val start = VrPose()
        val moved = start
            .orbit(200f, 0f, 450)
            .orbit(0f, 150f, 450)
            .orbit(-200f, 0f, 450)
            .orbit(0f, -150f, 450)
        assertEquals(start.yaw, moved.yaw, 1e-3f)
        assertEquals(start.pitch, moved.pitch, 1e-3f)
    }

    @Test
    fun `a diagonal drag does not tilt the horizon`() {
        // Any residual roll would show as one marker climbing while its opposite
        // sinks; W and E share a latitude, so their heights must stay equal.
        val pose = VrPose().orbit(120f, 90f, 450)
        val west = screenOf(pose, markers.getValue("W"))
        val east = screenOf(pose, markers.getValue("E"))
        if (west != null && east != null) {
            assertEquals(west.second, east.second, 0.03f)
        }
    }

    @Test
    fun `with the frame quarter-turned a horizontal drag carries the picture horizontally`() {
        val before = VrPose().withRotation(90)
        val after = before.orbit(160f, 0f, 450)
        val from = screenOf(before, markers.getValue("N")) ?: error("N off screen")
        val to = screenOf(after, markers.getValue("N")) ?: error("N off screen")
        assertTrue("dx=${to.first - from.first}", to.first - from.first > 0.05f)
        assertTrue("dy=${to.second - from.second}", abs(to.second - from.second) < 0.06f)
    }

    @Test
    fun `with the frame quarter-turned a vertical drag carries the picture vertically`() {
        val before = VrPose().withRotation(90)
        val after = before.orbit(0f, 160f, 450)
        val from = screenOf(before, markers.getValue("N")) ?: error("N off screen")
        val to = screenOf(after, markers.getValue("N")) ?: error("N off screen")
        assertTrue("dy=${to.second - from.second}", to.second - from.second > 0.05f)
        assertTrue("dx=${to.first - from.first}", abs(to.first - from.first) < 0.06f)
    }

    @Test
    fun `the projection maps the frame centre to the view centre`() {
        val pose = VrPose()
        val uv = equirectUv(floatArrayOf(0f, 0f, -1f), Projection.EQUIRECT_360)!!
        assertEquals(0.5f, uv[0], 1e-4f)
        assertEquals(0.5f, uv[1], 1e-4f)
        // and the pose's own matrix agrees with where the shader looks
        val centre = screenOf(pose, directionFor(0f, 0f))!!
        assertEquals(0.5f, centre.first, 1e-3f)
        assertEquals(0.5f, centre.second, 1e-3f)
    }

    @Test
    fun `a 180 frame discards what is behind the viewer`() {
        val forward = equirectUv(floatArrayOf(0f, 0f, -1f), Projection.EQUIRECT_180)
        val behind = equirectUv(floatArrayOf(0f, 0f, 1f), Projection.EQUIRECT_180)
        assertEquals(0.5f, forward!![0], 1e-4f)
        assertEquals(null, behind)
    }

    @Test
    fun `elevation is reported in degrees and round-trips through the home pose`() {
        val pose = VrPose().withView(-42f, 17f)
        assertEquals(-42f, pose.yawDegrees, 1e-3f)
        assertEquals(17f, pose.pitchDegrees, 1e-3f)
        assertEquals(-42f, pose.resetView().yawDegrees, 1e-3f)
        assertEquals(17f, pose.resetView().pitchDegrees, 1e-3f)
    }

    @Test
    fun `pitch stops short of the poles`() {
        var pose = VrPose()
        repeat(60) { pose = pose.orbit(0f, 400f, 450) }
        assertTrue(asin(sin(pose.pitch)) <= VrPose.MAX_PITCH + 1e-4f)
    }
}
