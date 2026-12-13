package com.sakura.encryptor.ui.screens.player

import androidx.compose.runtime.Composable
import com.sakura.encryptor.core.player.MediaKind
import com.sakura.encryptor.core.player.MediaTypes
import com.sakura.encryptor.ui.navigation.PlaybackSource

/**
 * Dispatches to the right player.
 *
 * [kind] is the caller's answer when it has one — a container whose name lost
 * its extension still says what it holds, and that answer must win over the
 * name. Falling back to the name here would open the video player for a
 * picture, which is exactly the bug this parameter exists to prevent.
 */
@Composable
fun PlayerScreen(
    uri: String,
    displayName: String,
    source: PlaybackSource,
    directory: String,
    onBack: () -> Unit,
    kind: MediaKind? = null,
    startPositionMs: Long = 0L,
    onOpenAudio: (uri: String, displayName: String, positionMs: Long) -> Unit = { _, _, _ -> },
) {
    when (kind ?: MediaTypes.kindOf(displayName)) {
        MediaKind.AUDIO -> MusicPlayerScreen(uri, displayName, source, directory, onBack)
        MediaKind.IMAGE -> ImageViewerScreen(uri, displayName, source, directory, onBack)
        // Video is the only one that also looks for side-loaded subtitles, and
        // the honest default when nothing else matched.
        else -> VideoPlayerScreen(
            uri = uri,
            displayName = displayName,
            source = source,
            directory = directory,
            onBack = onBack,
            startPositionMs = startPositionMs,
            onOpenAudio = onOpenAudio,
        )
    }
}
