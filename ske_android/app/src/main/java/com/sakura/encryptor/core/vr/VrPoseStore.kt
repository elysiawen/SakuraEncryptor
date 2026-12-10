package com.sakura.encryptor.core.vr

import android.content.Context
import org.json.JSONObject

/**
 * The per-file VR settings: frame orientation, stereo layout and where the camera
 * was left.
 *
 * The desktop client keeps the same map under `localStorage.ske_vr_pose`, keyed by
 * the file's base name, for the same reason: a recording that had to be turned a
 * quarter turn, or whose interesting direction is not the middle of the frame,
 * should open that way next time without the viewer rediscovering it.
 *
 * Kept in shared preferences rather than the DataStore settings because it is not
 * a user preference but a per-file note, and because it is written on every
 * look-around: a synchronous, tiny write is the right shape for that.
 */
data class StoredVrPose(
    val rotation: Int = 0,
    val mirrorX: Boolean = false,
    val mirrorY: Boolean = false,
    val layout: VrLayout = VrLayout.MONO,
    val eye: VrEye = VrEye.LEFT,
    val projection: Projection = Projection.EQUIRECT_360,
    /** Where the camera was left, in degrees; null when never moved. */
    val yaw: Float? = null,
    val pitch: Float? = null,
)

class VrPoseStore(context: Context) {

    private val prefs = context.applicationContext
        .getSharedPreferences("sakura_vr_pose", Context.MODE_PRIVATE)

    fun load(key: String): StoredVrPose? {
        if (key.isEmpty()) return null
        val raw = prefs.getString(key, null) ?: return null
        return try {
            val json = JSONObject(raw)
            StoredVrPose(
                rotation = json.optInt("rotation", 0),
                mirrorX = json.optBoolean("mirrorX", false),
                mirrorY = json.optBoolean("mirrorY", false),
                layout = when (json.optString("layout")) {
                    "sbs" -> VrLayout.SIDE_BY_SIDE
                    "tb" -> VrLayout.TOP_BOTTOM
                    else -> VrLayout.MONO
                },
                eye = if (json.optString("eye") == "right") VrEye.RIGHT else VrEye.LEFT,
                projection = when (json.optString("projection")) {
                    "180" -> Projection.EQUIRECT_180
                    "cubemap" -> Projection.CUBEMAP
                    else -> Projection.EQUIRECT_360
                },
                yaw = if (json.has("yaw")) json.optDouble("yaw").toFloat() else null,
                pitch = if (json.has("pitch")) json.optDouble("pitch").toFloat() else null,
            )
        } catch (_: Exception) {
            null
        }
    }

    fun save(key: String, pose: StoredVrPose) {
        if (key.isEmpty()) return
        val json = JSONObject().apply {
            put("rotation", pose.rotation)
            put("mirrorX", pose.mirrorX)
            put("mirrorY", pose.mirrorY)
            put(
                "layout",
                when (pose.layout) {
                    VrLayout.SIDE_BY_SIDE -> "sbs"
                    VrLayout.TOP_BOTTOM -> "tb"
                    VrLayout.MONO -> "mono"
                },
            )
            put("eye", if (pose.eye == VrEye.RIGHT) "right" else "left")
            put(
                "projection",
                when (pose.projection) {
                    Projection.EQUIRECT_180 -> "180"
                    Projection.CUBEMAP -> "cubemap"
                    Projection.EQUIRECT_360 -> "360"
                },
            )
            pose.yaw?.let { put("yaw", it.toDouble()) }
            pose.pitch?.let { put("pitch", it.toDouble()) }
        }
        prefs.edit().putString(key, json.toString()).apply()
    }

    /** The name a pose is remembered under: the file's own, without extension. */
    fun keyFor(displayName: String): String =
        displayName.substringAfterLast('/').substringAfterLast('\\').substringBeforeLast('.').lowercase()
}
