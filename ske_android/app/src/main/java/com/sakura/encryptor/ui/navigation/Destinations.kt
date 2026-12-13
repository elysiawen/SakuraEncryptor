package com.sakura.encryptor.ui.navigation

import android.net.Uri
import com.sakura.encryptor.core.player.MediaKind

/** All navigation routes in one place. */
object Routes {
    const val BROWSE = "browse"
    const val LOCAL = "local"

    /** Standalone file-encryption workspace, kept out of the local browser. */
    const val ENCRYPT = "encrypt"

    /** Upload and download queues in one page. */
    const val TRANSFERS = "transfers"
    const val SETTINGS = "settings"

    /**
     * Profile management, opening on the cloud or the local half.
     *
     * The local browser links straight to the local tab, so the entry that says
     * "配置" lands where the local libraries are managed rather than on the
     * cloud list.
     */
    const val PROFILES_ARG_TAB = "tab"
    const val PROFILES = "profiles?$PROFILES_ARG_TAB={$PROFILES_ARG_TAB}"

    fun profiles(tab: String = "cloud"): String = "profiles?$PROFILES_ARG_TAB=$tab"

    /** Storages of the embedded OpenList server. */
    const val OPENLIST_STORAGE = "openlist_storage"

    /** Port and admin account of the embedded OpenList server. */
    const val OPENLIST_SERVER = "openlist_server"

    const val STORAGE_ARG_ID = "storageId"
    const val STORAGE_ARG_DRIVER = "driver"

    /** `storageId = -1` means "create a storage for this driver". */
    const val STORAGE_EDIT =
        "openlist_storage_edit?$STORAGE_ARG_ID={$STORAGE_ARG_ID}&$STORAGE_ARG_DRIVER={$STORAGE_ARG_DRIVER}"
    const val NEW_STORAGE_ID = -1

    fun storageEdit(id: Int? = null, driver: String = ""): String =
        "openlist_storage_edit?$STORAGE_ARG_ID=${id ?: NEW_STORAGE_ID}" +
            "&$STORAGE_ARG_DRIVER=${Uri.encode(driver)}"

    const val PROFILE_ARG_ID = "profileId"

    /** `profileId = -1` means "create a new profile". */
    const val PROFILE_EDIT = "profile_edit?$PROFILE_ARG_ID={$PROFILE_ARG_ID}"
    const val NEW_PROFILE_ID = -1L

    fun profileEdit(id: Long?): String = "profile_edit?$PROFILE_ARG_ID=${id ?: NEW_PROFILE_ID}"

    const val PLAYER_ARG_URI = "uri"
    const val PLAYER_ARG_NAME = "name"
    const val PLAYER_ARG_SOURCE = "source"

    /** Folder the media came from — used to discover side-loaded subtitles. */
    const val PLAYER_ARG_DIR = "dir"

    /**
     * The media kind, when the caller knows better than the file name.
     *
     * A container whose name lost its extension still holds a video or an
     * image, and the container itself says which. Without this the player would
     * fall back to the name, decide "other", and open the video player for a
     * picture.
     */
    const val PLAYER_ARG_KIND = "kind"

    /**
     * Where to start, in milliseconds. Switching between the picture and the
     * audio screen is the same file with the same position, and the position
     * has to travel with the route: the two players do not share a session.
     * Zero means "resume from history".
     */
    const val PLAYER_ARG_POSITION = "pos"

    const val PLAYER = "player?$PLAYER_ARG_URI={$PLAYER_ARG_URI}" +
        "&$PLAYER_ARG_NAME={$PLAYER_ARG_NAME}" +
        "&$PLAYER_ARG_SOURCE={$PLAYER_ARG_SOURCE}" +
        "&$PLAYER_ARG_DIR={$PLAYER_ARG_DIR}" +
        "&$PLAYER_ARG_KIND={$PLAYER_ARG_KIND}" +
        "&$PLAYER_ARG_POSITION={$PLAYER_ARG_POSITION}"

    fun player(
        uri: String,
        displayName: String,
        source: String,
        dir: String = "",
        kind: String = "",
        positionMs: Long = 0L,
    ): String =
        "player?$PLAYER_ARG_URI=${Uri.encode(uri)}" +
            "&$PLAYER_ARG_NAME=${Uri.encode(displayName)}" +
            "&$PLAYER_ARG_SOURCE=${Uri.encode(source)}" +
            "&$PLAYER_ARG_DIR=${Uri.encode(dir)}" +
            "&$PLAYER_ARG_KIND=${Uri.encode(kind)}" +
            "&$PLAYER_ARG_POSITION=$positionMs"

    /**
     * A video listened to instead of watched.
     *
     * A route of its own rather than a flag on [PLAYER]: the two screens replace
     * each other, and the mini player has to reopen this one for a video that is
     * playing as audio. Reusing one destination for both made the return trip
     * land on a stale entry.
     */
    const val AUDIO = "audio?$PLAYER_ARG_URI={$PLAYER_ARG_URI}" +
        "&$PLAYER_ARG_NAME={$PLAYER_ARG_NAME}" +
        "&$PLAYER_ARG_SOURCE={$PLAYER_ARG_SOURCE}" +
        "&$PLAYER_ARG_DIR={$PLAYER_ARG_DIR}" +
        "&$PLAYER_ARG_KIND={$PLAYER_ARG_KIND}" +
        "&$PLAYER_ARG_POSITION={$PLAYER_ARG_POSITION}"

    fun audio(
        uri: String,
        displayName: String,
        source: String,
        dir: String = "",
        kind: String = MediaKind.VIDEO.name,
        positionMs: Long = 0L,
    ): String =
        "audio?$PLAYER_ARG_URI=${Uri.encode(uri)}" +
            "&$PLAYER_ARG_NAME=${Uri.encode(displayName)}" +
            "&$PLAYER_ARG_SOURCE=${Uri.encode(source)}" +
            "&$PLAYER_ARG_DIR=${Uri.encode(dir)}" +
            "&$PLAYER_ARG_KIND=${Uri.encode(kind)}" +
            "&$PLAYER_ARG_POSITION=$positionMs"

    /**
     * Decode a [PLAYER_ARG_KIND] value into a [MediaKind], or null when absent.
     *
     * Null means "the caller did not say", which is different from a kind that
     * turned out to be `OTHER`: the first falls back to the file name, the
     * second is a real answer. An unreadable value is treated as absent rather
     * than throwing out of the navigation graph.
     */
    fun parseKind(raw: String?): MediaKind? =
        raw?.takeIf { it.isNotBlank() }
            ?.let { runCatching { MediaKind.valueOf(it) }.getOrNull() }

    /** The drawer destinations, in order. Encryption leads and is the start screen. */
    val mainDestinations = listOf(ENCRYPT, BROWSE, LOCAL, TRANSFERS, SETTINGS)
}

/** Where a playback request came from. */
enum class PlaybackSource {
    /** A remote AList raw_url consumed through the decrypting HTTP source. */
    CLOUD,

    /** A local content:// document consumed through the decrypting SAF source. */
    LOCAL;

    companion object {
        fun fromId(id: String?): PlaybackSource =
            entries.firstOrNull { it.name.equals(id, ignoreCase = true) } ?: CLOUD
    }
}
