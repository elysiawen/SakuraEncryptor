package com.sakura.encryptor.core.vr

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.sin
import kotlin.math.tan

/**
 * Where the camera is pointing, and where the picture sits inside the frame.
 *
 * This is the Android side of `ske_desktop/src/renderer/utils/vr.js`, and it is
 * kept as the same maths on purpose: the same pose has to look identical on both
 * clients, a file the viewer corrected on the desktop has to open the same way on
 * a phone, and the tests below are ports of the desktop assertions.
 *
 * The camera is a heading and an elevation — two numbers, not an accumulated
 * rotation matrix. Two numbers cannot drift: panning right then down then left
 * then up by the same amounts lands exactly where it started, which is what
 * stops a panorama from creeping askew while the user drags around it.
 *
 * The frame orientation (`rotation`) is folded into the sampling on the inside,
 * so a quarter-turned frame spins about the middle of the screen wherever the
 * camera points. Because of that, a drag has to be turned back by `-rotation`
 * first, otherwise a horizontal drag on a quarter-turned frame would slide the
 * picture sideways instead of following the pointer.
 */
data class VrPose(
    /** Heading in radians; positive turns the picture right (the camera left). */
    val yaw: Float = 0f,
    /** Elevation in radians; positive looks up. */
    val pitch: Float = 0f,
    /** Quarter turns applied to the captured frame, in radians. */
    val rotation: Float = 0f,
    val mirrorX: Boolean = false,
    val mirrorY: Boolean = false,
    /** Vertical field of view in degrees. */
    val fov: Float = DEFAULT_FOV,
    /** The pose a double tap returns to, which is where the file opened. */
    val homeYaw: Float = 0f,
    val homePitch: Float = 0f,
) {
    companion object {
        const val DEFAULT_FOV = 75f
        const val MIN_FOV = 25f
        const val MAX_FOV = 115f

        /** Keeps the view off the poles, where the equirectangular mapping degenerates. */
        const val MAX_PITCH = (PI / 2 - 0.02).toFloat()

        /** The quarter turns the menu offers, in degrees. */
        val ROTATIONS = intArrayOf(0, 90, 180, 270)
    }

    /** Heading and elevation in degrees, which is how they are stored. */
    val yawDegrees: Float get() = yaw * 180f / PI.toFloat()
    val pitchDegrees: Float get() = pitch * 180f / PI.toFloat()

    /**
     * Pointer movement in CSS pixels; the picture follows the pointer.
     *
     * `heightPx` is the height of the surface the drag happened on: the rotation
     * per pixel follows the field of view, so a drag across the screen always
     * turns the view by the same angle no matter how big the screen is.
     */
    fun orbit(dx: Float, dy: Float, heightPx: Int): VrPose {
        val perPixel = (fov * PI.toFloat() / 180f) / heightPx.coerceAtLeast(1)
        val step = perPixel * DRAG_GAIN
        val cosRoll = cos(rotation)
        val sinRoll = sin(rotation)
        // The delta is turned back by the frame's rotation: the rotation is baked
        // into the sampling on the inside, so the camera axes sit at ninety
        // degrees to the picture on a quarter-turned frame.
        val dragX = dx * cosRoll + dy * sinRoll
        val dragY = -dx * sinRoll + dy * cosRoll
        return copy(
            yaw = yaw + dragX * step,
            pitch = (pitch + dragY * step).coerceIn(-MAX_PITCH, MAX_PITCH),
        )
    }

    /** Pinch/scroll zoom, in degrees. */
    fun zoom(delta: Float): VrPose =
        copy(fov = (fov * delta).coerceIn(MIN_FOV, MAX_FOV))

    /** Back to where the file opened. */
    fun resetView(): VrPose = copy(yaw = homeYaw, pitch = homePitch, fov = DEFAULT_FOV)

    /** Start looking at the given heading/elevation, in degrees. */
    fun withView(yawDegrees: Float, pitchDegrees: Float): VrPose {
        val homeYaw = yawDegrees * PI.toFloat() / 180f
        val homePitch = (pitchDegrees * PI.toFloat() / 180f).coerceIn(-MAX_PITCH, MAX_PITCH)
        return copy(yaw = homeYaw, pitch = homePitch, homeYaw = homeYaw, homePitch = homePitch)
    }

    /** Turn the frame by quarter turns, in degrees. */
    fun withRotation(degrees: Int): VrPose {
        val wrapped = ((degrees % 360) + 360) % 360
        return copy(rotation = if (wrapped in ROTATIONS) wrapped * PI.toFloat() / 180f else 0f)
    }

    /** The projection matrix the shader multiplies a camera ray by. */
    fun orientation(): FloatArray = orientationMatrix(
        yaw = yaw,
        pitch = pitch,
        rotation = rotation,
        mirrorX = mirrorX,
        mirrorY = mirrorY,
    )
}

/** How much of a screen-height drag turns the view by the full field of view. */
private const val DRAG_GAIN = 0.9f

/** Column-major 3×3 product, the layout `glUniformMatrix3fv` expects. */
internal fun multiply(a: FloatArray, b: FloatArray): FloatArray {
    val out = FloatArray(9)
    for (column in 0 until 3) {
        for (row in 0 until 3) {
            out[column * 3 + row] =
                a[row] * b[column * 3] +
                    a[3 + row] * b[column * 3 + 1] +
                    a[6 + row] * b[column * 3 + 2]
        }
    }
    return out
}

internal fun rotationX(angle: Float): FloatArray {
    val c = cos(angle)
    val s = sin(angle)
    return floatArrayOf(1f, 0f, 0f, 0f, c, s, 0f, -s, c)
}

internal fun rotationY(angle: Float): FloatArray {
    val c = cos(angle)
    val s = sin(angle)
    return floatArrayOf(c, 0f, -s, 0f, 1f, 0f, s, 0f, c)
}

internal fun rotationZ(angle: Float): FloatArray {
    val c = cos(angle)
    val s = sin(angle)
    return floatArrayOf(c, s, 0f, -s, c, 0f, 0f, 0f, 1f)
}

/**
 * The sampling matrix, column-major: `Ry(yaw) * Rx(pitch) * Rz(rotation)`,
 * mirrored afterwards.
 *
 * The order is the whole point. Yaw about the world's vertical comes first and
 * pitch about the camera's own right axis second, which keeps the horizon level:
 * the camera tilts but never rolls. Composing the other way round — the usual
 * turntable `Rx * Ry` — turns a diagonal drag into a little roll that never comes
 * back, and the horizon visibly creeps askew the longer the user pans.
 */
internal fun orientationMatrix(
    yaw: Float,
    pitch: Float,
    rotation: Float,
    mirrorX: Boolean,
    mirrorY: Boolean,
): FloatArray {
    var matrix = multiply(multiply(rotationY(yaw), rotationX(pitch)), rotationZ(rotation))
    if (mirrorX) {
        for (index in intArrayOf(0, 3, 6)) matrix[index] = -matrix[index]
    }
    if (mirrorY) {
        for (index in intArrayOf(1, 4, 7)) matrix[index] = -matrix[index]
    }
    return matrix
}

/** Tangent of half the vertical field of view, which the shader needs. */
internal fun tanHalfFov(fovDegrees: Float): Float = tan(fovDegrees * PI.toFloat() / 360f)

/**
 * The equirectangular coordinate the shader samples for one camera ray.
 *
 * Kept here (rather than only in GLSL) so the projection rules can be tested on
 * a JVM: the shader is a transliteration of this function.
 *
 * @param ray camera-space direction, already normalised is not required
 * @param projection [Projection.EQUIRECT_360] or [Projection.EQUIRECT_180]
 * @return `[u, v]`, or null when the direction is outside a 180° frame
 */
internal fun equirectUv(ray: FloatArray, projection: Projection): FloatArray? {
    val length = kotlin.math.sqrt(ray[0] * ray[0] + ray[1] * ray[1] + ray[2] * ray[2])
    val x = ray[0] / length
    val y = ray[1] / length
    val z = ray[2] / length

    // Signed angle from straight ahead (-Z), positive towards +X.
    val lon = kotlin.math.atan2(x, -z)
    val lat = kotlin.math.asin(y.coerceIn(-1f, 1f))

    return when (projection) {
        Projection.EQUIRECT_180 -> {
            if (abs(lon) > PI.toFloat() * 0.5f) null
            else floatArrayOf(0.5f + lon / PI.toFloat(), 0.5f - lat / PI.toFloat())
        }
        Projection.EQUIRECT_360 -> {
            val u = 0.5f + lon / (2f * PI.toFloat())
            floatArrayOf(u, kotlin.math.acos(y.coerceIn(-1f, 1f)) / PI.toFloat())
        }
        Projection.CUBEMAP -> null
    }
}

/** How much of the sphere one eye of the frame covers. */
enum class Projection { EQUIRECT_360, EQUIRECT_180, CUBEMAP }

/** Which half of a stereo frame is shown; a phone screen cannot show both. */
enum class VrLayout { MONO, SIDE_BY_SIDE, TOP_BOTTOM }

/** The eye a stereo frame is read from. */
enum class VrEye { LEFT, RIGHT }
