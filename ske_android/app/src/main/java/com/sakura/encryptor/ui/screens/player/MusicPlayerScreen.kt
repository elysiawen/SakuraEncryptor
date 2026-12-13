package com.sakura.encryptor.ui.screens.player

import com.sakura.encryptor.R
import com.sakura.encryptor.ui.i18n.t

import android.app.Activity
import android.content.res.Configuration
import android.net.Uri
import android.view.WindowManager
import android.util.Log
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ArrowBack
import androidx.compose.material.icons.rounded.Forward10
import androidx.compose.material.icons.rounded.Lyrics
import androidx.compose.material.icons.rounded.MusicNote
import androidx.compose.material.icons.rounded.Pause
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.PlaylistPlay
import androidx.compose.material.icons.rounded.Replay10
import androidx.compose.material.icons.rounded.Repeat
import androidx.compose.material.icons.rounded.RepeatOne
import androidx.compose.material.icons.rounded.Shuffle
import androidx.compose.material.icons.rounded.SkipNext
import androidx.compose.material.icons.rounded.SkipPrevious
import androidx.compose.material.icons.rounded.Videocam
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.foundation.clickable
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material3.FilledTonalButton
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.roundToInt
import androidx.core.os.bundleOf
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import coil.compose.AsyncImage
import com.sakura.encryptor.BuildConfig
import com.sakura.encryptor.core.player.AudioTagLoader
import com.sakura.encryptor.core.player.AudioTags
import com.sakura.encryptor.core.player.PlaybackExtras
import com.sakura.encryptor.core.player.LrcParser
import com.sakura.encryptor.core.player.LyricLine
import com.sakura.encryptor.core.player.LyricsLoader
import com.sakura.encryptor.core.player.MediaKind
import com.sakura.encryptor.core.player.MediaTypes
import com.sakura.encryptor.core.player.MusicPlaybackService
import com.sakura.encryptor.core.player.queueUriFor
import com.sakura.encryptor.core.playlist.PlaylistItem
import com.sakura.encryptor.core.session.NameKeyCache
import com.sakura.encryptor.core.subtitle.SubtitleCues
import com.sakura.encryptor.ui.appContainer
import com.sakura.encryptor.ui.components.LocalMusicController
import com.sakura.encryptor.ui.components.PlaybackErrorOverlay
import com.sakura.encryptor.ui.components.PlaylistSheet
import com.sakura.encryptor.ui.components.describePlaybackError
import com.sakura.encryptor.ui.navigation.PlaybackSource
import com.sakura.encryptor.ui.util.formatDuration
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext

@Composable
fun MusicPlayerScreen(
    uri: String,
    displayName: String,
    source: PlaybackSource,
    directory: String,
    onBack: () -> Unit,
    /**
     * What the queue holds. A video opens here when it is played as audio: the
     * picture is deselected, and [onOpenVideo] offers the way back to it.
     */
    kind: MediaKind = MediaKind.AUDIO,
    /** Where the first item starts; a switch from the video screen names its spot. */
    startPositionMs: Long = 0L,
    /**
     * The way back to the picture. Arguments are the track that is on now and
     * its position: the queue may have moved on since this screen opened.
     */
    onOpenVideo: ((uri: String, displayName: String, positionMs: Long) -> Unit)? = null,
) {
    val context = LocalContext.current
    val container = appContainer()

    // Local files are protected by the standalone local password, remote ones
    // by the active cloud profile's password.
    val password = remember(source) {
        when (source) {
            PlaybackSource.LOCAL -> container.localVault.password.orEmpty()
            PlaybackSource.CLOUD -> container.vault.password.orEmpty()
        }
    }

    // The player lives in [MusicPlaybackService]; this screen only drives the
    // connection the app already holds, so the mini player and this screen are
    // always talking to the same session.
    val controller = LocalMusicController.current

    // A video played as audio: deselect its picture so the session decodes the
    // sound only. The parameter lives on the player, so it also holds while
    // this screen is gone.
    LaunchedEffect(controller, kind) {
        val player = controller ?: return@LaunchedEffect
        player.trackSelectionParameters = player.trackSelectionParameters.buildUpon()
            .setTrackTypeDisabled(C.TRACK_TYPE_VIDEO, kind == MediaKind.VIDEO)
            .build()
    }

    var isPlaying by remember { mutableStateOf(false) }
    var positionMs by remember { mutableLongStateOf(0L) }
    var durationMs by remember { mutableLongStateOf(0L) }
    var repeatMode by remember { mutableIntStateOf(Player.REPEAT_MODE_OFF) }
    var shuffleEnabled by remember { mutableStateOf(false) }
    var isDragging by remember { mutableStateOf(false) }
    var dragValue by remember { mutableFloatStateOf(0f) }

    var lyrics by remember { mutableStateOf<List<LyricLine>>(emptyList()) }
    var lyricsLoading by remember { mutableStateOf(true) }
    var artwork by remember { mutableStateOf<ByteArray?>(null) }

    // Tags read from the file itself. They arrive with the same metadata as the
    // art, and supersede the decrypted file name.
    var tagTitle by remember { mutableStateOf<String?>(null) }
    var tagArtist by remember { mutableStateOf<String?>(null) }
    var tagAlbum by remember { mutableStateOf<String?>(null) }

    var isBuffering by remember { mutableStateOf(true) }
    var showBuffering by remember { mutableStateOf(false) }

    // The grace period only exists to keep a *fast* seek from flickering the
    // indicator. A cloud seek takes long enough to be seen, and that is wanted:
    // a drag with no sign of life reads as "it did nothing". Showing it is cheap
    // now that it sits in the corner instead of replacing the cover.
    LaunchedEffect(isBuffering) {
        if (isBuffering) {
            delay(BUFFER_GRACE_MS)
            showBuffering = true
        } else {
            showBuffering = false
        }
    }

    // ---- playlist -----------------------------------------------------------
    var playlist by remember { mutableStateOf<List<PlaylistItem>>(emptyList()) }
    var showPlaylist by remember { mutableStateOf(false) }
    // The hand-off position from the video screen; zero once it has been used.
    var pendingStartMs by remember { mutableStateOf(startPositionMs) }

    val fromCloud = source == PlaybackSource.CLOUD

    /**
     * The track's own title, or null when the container carries none.
     *
     * Reading this *before* playback is what lets the media notification show the
     * real name: the notification renders the MediaItem's own metadata, and a
     * title cannot be corrected afterwards without restarting the track.
     *
     * Reads through [AppContainer.trackTags], so the full tag set (and the
     * miss, cached as an empty object) is shared with the now-playing screen.
     */
    suspend fun tagTitleOf(item: PlaylistItem): String? {
        container.trackTags[item.locator]?.let { tags ->
            return tags.title?.takeIf { it.isNotBlank() }
        }

        val uri = container.playlistRepository.resolveUri(item, fromCloud) ?: return null
        val tags = runCatching {
            AudioTagLoader.load(container.cipherBlockSourceFactory.create(Uri.parse(uri)), password)
        }.getOrNull()
        container.trackTags[item.locator] = tags ?: AudioTags()
        return tags?.title?.takeIf { it.isNotBlank() }
    }

    // Which queue entry the session is on, tracked as state because reading it
    // straight off the controller is not observable from Compose.
    var currentLocator by remember { mutableStateOf<String?>(null) }
    val playlistIndex = playlist.indexOfFirst { it.locator == currentLocator }

    // Set when playback fails irrecoverably, so the user gets a reason and a
    // way out instead of a silent stop.
    var playbackError by remember { mutableStateOf<String?>(null) }

    val currentName = playlist.firstOrNull { it.locator == currentLocator }
        ?.displayName
        ?: displayName

    fun playItem(item: PlaylistItem) {
        val index = playlist.indexOfFirst { it.locator == item.locator }
        if (index >= 0) controller?.seekTo(index, 0L)
    }

    fun playNext() {
        controller?.seekToNextMediaItem()
    }

    fun playPrevious() {
        controller?.seekToPreviousMediaItem()
    }

    // Keep the screen on while the player is open: glanceable playback (lyrics,
    // cover) is the page's whole job, and a dimming screen fights that.
    DisposableEffect(Unit) {
        val window = (context as? Activity)?.window
        window?.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        onDispose { window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) }
    }

    DisposableEffect(controller) {
        val player = controller
        if (player == null) {
            onDispose { }
        } else {
            val listener = object : Player.Listener {
                override fun onPlaybackStateChanged(playbackState: Int) {
                    isBuffering = playbackState == Player.STATE_BUFFERING
                    // Reaching READY means whatever went wrong has been recovered.
                    if (playbackState == Player.STATE_READY) playbackError = null
                }

                override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
                    trace("transition mediaId=${mediaItem?.mediaId}")
                    currentLocator = mediaItem?.mediaId
                    // New track: drop the previous track's picture and tags until
                    // its own arrive.
                    artwork = null
                    tagTitle = null
                    tagArtist = null
                    tagAlbum = null
                }

                override fun onMediaMetadataChanged(mediaMetadata: MediaMetadata) {
                    // The picture comes from here regardless: ExoPlayer decodes
                    // it out of the container, which is exactly what the media
                    // notification renders, and it reaches formats our own parser
                    // cannot (m4a, for one).
                    mediaMetadata.artworkData?.let { artwork = it }

                    // Tags are a fallback for those same formats. Our parser is
                    // the primary source because it can tell a real tag from the
                    // file name we seeded as the title — ExoPlayer keeps that
                    // name, so for it the two look identical. Artist and album
                    // are not seeded, so they carry no such ambiguity.
                    if (tagTitle == null) {
                        mediaMetadata.title?.toString()?.takeIf { it.isNotBlank() }
                            ?.let { tagTitle = it }
                    }
                    if (tagArtist == null) {
                        mediaMetadata.artist?.toString()?.takeIf { it.isNotBlank() }
                            ?.let { tagArtist = it }
                    }
                    if (tagAlbum == null) {
                        mediaMetadata.albumTitle?.toString()?.takeIf { it.isNotBlank() }
                            ?.let { tagAlbum = it }
                    }
                }

                override fun onPlayerError(error: PlaybackException) {
                    playbackError = describePlaybackError(error)
                }
            }
            player.addListener(listener)

            // Listeners only report *changes*, and arriving on this screen
            // halfway through a track produces none — so seed everything from the
            // session. Without this the screen sits on its defaults: a spinner
            // that never stops, and no cover art.
            currentLocator = player.currentMediaItem?.mediaId
            isBuffering = player.playbackState == Player.STATE_BUFFERING
            isPlaying = player.isPlaying
            player.mediaMetadata.artworkData?.let { artwork = it }
            trace("listener attached, mediaId=$currentLocator")

            onDispose { player.removeListener(listener) }
        }
    }

    // Hand the folder to the session once, unless it is already playing from
    // this queue — reopening the player mid-song must not restart it.
    LaunchedEffect(controller, uri, directory) {
        val player = controller ?: return@LaunchedEffect
        if (directory.isBlank()) return@LaunchedEffect

        val nameKey = runCatching { NameKeyCache.get(password) }.getOrNull()
            ?: return@LaunchedEffect

        val items = container.playlistRepository.load(
            directory = directory,
            fromCloud = source == PlaybackSource.CLOUD,
            kind = kind,
            nameKey = nameKey,
        )
        playlist = items
        trace("queue loaded: ${items.size} items, playing=${player.currentMediaItem?.mediaId}")
        if (items.isEmpty()) return@LaunchedEffect

        val requestedIndex = items.indexOfFirst { it.displayName == displayName }.coerceAtLeast(0)

        // Stand down only when the session is already playing the track that was
        // asked for — that is the reopen-from-the-notification case. Finding the
        // current track *somewhere* in the queue is not enough: picking a
        // different song from the same folder has to switch to it, and an earlier
        // version of this check silently swallowed exactly that.
        if (items[requestedIndex].locator == player.currentMediaItem?.mediaId) {
            trace("already on the requested track; keeping the session")
            return@LaunchedEffect
        }

        // Looping now comes from the player's repeat mode, so there is no
        // manual wrap-around left to do here.
        val startIndex = requestedIndex

        val mediaItems = items.mapIndexed { index, item ->
            MediaItem.Builder()
                // The locator doubles as the media id, so the sheet and the
                // session always agree on which entry is playing.
                .setMediaId(item.locator)
                // Cloud entries stay a placeholder until they are played; the
                // resolver swaps in the direct url at that point.
                .setUri(if (fromCloud) queueUriFor(item.locator) else Uri.parse(item.locator))
                .setMediaMetadata(
                    MediaMetadata.Builder()
                        // The media notification renders this very title, and it
                        // cannot be corrected later without restarting the track
                        // — so the entry about to play gets its real name now.
                        .setTitle(
                            if (index == startIndex && kind == MediaKind.AUDIO) {
                                tagTitleOf(item) ?: item.displayName
                            } else {
                                item.displayName
                            }
                        )
                        // Carried so the mini player can reopen the full player
                        // for this entry: the title holds a tag, which cannot
                        // identify the queue entry it came from.
                        .setExtras(
                            bundleOf(
                                PlaybackExtras.DISPLAY_NAME to item.displayName,
                                PlaybackExtras.SOURCE to source.name,
                                PlaybackExtras.DIRECTORY to directory,
                                PlaybackExtras.MEDIA_KIND to kind.name,
                            )
                        )
                        .build()
                )
                .build()
        }

        player.setMediaItems(mediaItems, startIndex, pendingStartMs.coerceAtLeast(0L))
        pendingStartMs = 0L
        player.prepare()
        player.play()

        // Then fill in the rest. Swapping an entry that is not playing leaves the
        // audio untouched, so this runs while the first track plays — and by the
        // time the user reaches those entries, the notification already shows the
        // right name. Batching keeps a big folder from opening hundreds of reads
        // at once.
        //
        // Video entries are already named correctly, and reading their
        // containers for tags would only add work.
        if (kind == MediaKind.AUDIO) {
            for (chunk in items.withIndex().chunked(TAG_PREFETCH_BATCH)) {
                val resolved = coroutineScope {
                    chunk.map { (index, item) -> async { index to tagTitleOf(item) } }.awaitAll()
                }

                for ((index, title) in resolved) {
                    if (title == null || title == items[index].displayName) continue
                    // Never touch the entry that is playing: replacing it restarts it.
                    if (index == player.currentMediaItemIndex) continue
                    runCatching {
                        val existing = player.getMediaItemAt(index)
                        player.replaceMediaItem(
                            index,
                            existing.buildUpon()
                                .setMediaMetadata(
                                    existing.mediaMetadata.buildUpon().setTitle(title).build()
                                )
                                .build(),
                        )
                    }
                }
            }
        }
    }

    // Lyrics and cover art need a readable url, which for a cloud entry only
    // exists once it has been resolved. The resolver caches, so this costs
    // nothing extra when the player already resolved the same track.
    var currentUri by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(currentLocator) {
        val locator = currentLocator ?: return@LaunchedEffect
        currentUri = if (source == PlaybackSource.CLOUD) {
            container.queueUriResolver.resolve(locator)?.toString()
        } else {
            locator
        }
        trace("locator=$locator uri=$currentUri")
    }

    // The panel below the title is shared: lyrics for a song, subtitles for a
    // video. Its empty state has to say which one was looked for.
    fun emptyPanelText(): String =
        if (kind == MediaKind.VIDEO) t(R.string.player_no_subtitles)
        else t(R.string.player_lyrics_found)

    // A video has no lyrics, but it may ship side-loaded subtitles. Those take
    // the same panel: every cue becomes a line, which can be scrolled and
    // tapped to jump — exactly what the lyrics view already does.
    suspend fun subtitlesForVideo(): List<LyricLine> {
        if (directory.isBlank() || password.isEmpty()) return emptyList()
        val nameKey = runCatching { NameKeyCache.get(password) }.getOrNull()
            ?: return emptyList()

        val tracks = if (fromCloud) {
            container.subtitleRepository.scanCloud(directory, currentName, nameKey)
        } else {
            container.subtitleRepository.scanLocal(Uri.parse(directory), currentName, nameKey)
        }
        val track = tracks.firstOrNull() ?: return emptyList()

        // materialize() decrypts and writes the text; reading it back is all
        // that is left to do.
        val file = container.subtitleRepository.materialize(track, password)
            ?: return emptyList()
        // Read and parse off the main thread: a feature-length subtitle file is
        // large enough to drop a frame or two.
        return withContext(Dispatchers.IO) {
            val text = runCatching { file.readText() }.getOrNull() ?: return@withContext emptyList()
            SubtitleCues.parse(text, track.extension)
        }
    }

    // Loaded per entry, not per url: the subtitles sit beside the file, so the
    // resolved url is irrelevant and keying on it would scan twice per change.
    LaunchedEffect(currentLocator) {
        if (kind != MediaKind.VIDEO) return@LaunchedEffect
        currentLocator ?: return@LaunchedEffect
        lyricsLoading = true
        lyrics = subtitlesForVideo()
        lyricsLoading = false
    }

    // Lyrics, preferring a `.lrc` sitting next to the track: that is how most
    // libraries ship them, and a file placed on purpose usually beats the
    // embedded copy. Whatever is inside the audio is the fallback.
    LaunchedEffect(currentLocator, currentUri) {
        val locator = currentLocator ?: return@LaunchedEffect
        val url = currentUri ?: return@LaunchedEffect

        // Lyrics are for audio; a video has subtitles instead.
        if (kind == MediaKind.VIDEO) return@LaunchedEffect

        // A track visited in this session already has its lyrics cached.
        container.trackLyrics[locator]?.let { cached ->
            lyrics = cached
            lyricsLoading = false
            return@LaunchedEffect
        }

        lyricsLoading = true

        val nameKey = runCatching { NameKeyCache.get(password) }.getOrNull()
        val sibling = if (nameKey != null && directory.isNotBlank()) {
            runCatching {
                container.siblingLyricsLoader.load(
                    directory = directory,
                    fromCloud = fromCloud,
                    displayName = currentName,
                    nameKey = nameKey,
                    password = password,
                )
            }.getOrNull()
        } else {
            null
        }

        lyrics = sibling ?: runCatching {
            LyricsLoader.load(container.cipherBlockSourceFactory.create(Uri.parse(url)), password)
        }.getOrNull().orEmpty()

        // Cache the empty result too: a track without lyrics shouldn't
        // re-read the file on every visit.
        container.trackLyrics[locator] = lyrics
        lyricsLoading = false
    }

    // Title, artist and album, read straight from the file. This is the primary
    // source because it can distinguish "the file carries this tag" from "we
    // fell back to the file name" — the session's metadata cannot, since it
    // keeps whatever title we seeded. Whatever this misses, the listener below
    // fills in from the session.
    LaunchedEffect(currentLocator, currentUri) {
        val locator = currentLocator ?: return@LaunchedEffect
        val url = currentUri ?: return@LaunchedEffect

        // Video files are identified by their names here; a container read for
        // tags would add nothing.
        if (kind != MediaKind.AUDIO) return@LaunchedEffect

        // A track visited in this session already has its tags cached.
        container.trackTags[locator]?.let { cached ->
            cached.title?.let { tagTitle = it }
            cached.artist?.let { tagArtist = it }
            cached.album?.let { tagAlbum = it }
            if (artwork == null) cached.artwork?.let { artwork = it }
            return@LaunchedEffect
        }

        val tags = runCatching {
            AudioTagLoader.load(container.cipherBlockSourceFactory.create(Uri.parse(url)), password)
        }.getOrNull()

        // Cache the miss too, so a tagless track is only read once per session.
        container.trackTags[locator] = tags ?: AudioTags()
        tags ?: return@LaunchedEffect

        // Only assign what was actually found, so the session's fallback
        // survives when a tag is absent here.
        tags.title?.let { tagTitle = it }
        tags.artist?.let { tagArtist = it }
        tags.album?.let { tagAlbum = it }
        // Never clobber a picture the session already handed us.
        if (artwork == null) tags.artwork?.let { artwork = it }
    }

    LaunchedEffect(controller) {
        val player = controller ?: return@LaunchedEffect
        while (true) {
            isPlaying = player.isPlaying
            // Re-read the modes too: this screen can be left and re-entered,
            // and the local state must catch up with the live session.
            repeatMode = player.repeatMode
            shuffleEnabled = player.shuffleModeEnabled
            if (!isDragging) {
                positionMs = player.currentPosition.coerceAtLeast(0L)
            }
            val reported = player.duration
            durationMs = if (reported > 0) reported else 0L
            delay(400)
        }
    }

    val shownPosition = if (isDragging) dragValue.toLong() else positionMs
    val sliderMax = durationMs.toFloat().coerceAtLeast(1f)

    val currentLyricIndex = remember(lyrics, shownPosition) {
        if (lyrics.isEmpty()) -1
        else lyrics.indexOfLast { it.timeMs in 1..shownPosition }
    }

    val syncedLyrics = remember(lyrics) { LrcParser.isSynced(lyrics) }

    // Landscape puts the cover/controls on the left and the lyrics on the
    // right; portrait stacks everything vertically.
    val isLandscape =
        LocalConfiguration.current.orientation == Configuration.ORIENTATION_LANDSCAPE

    // ── shared building blocks for both orientations ──────────────────

    @Composable
    fun CoverArt(modifier: Modifier) {
        Box(
            modifier = modifier
                .clip(MaterialTheme.shapes.extraLarge)
                .background(
                    Brush.linearGradient(
                        listOf(
                            MaterialTheme.colorScheme.primaryContainer,
                            MaterialTheme.colorScheme.secondaryContainer,
                        )
                    )
                ),
            contentAlignment = Alignment.Center,
        ) {
            // The disc never turns into a spinner. The cover is what identifies
            // the track, so it stays put and loading is reported beside it.
            val cover = artwork
            if (cover != null) {
                AsyncImage(
                    model = cover,
                    contentDescription = null,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier.fillMaxSize(),
                )
            } else {
                Icon(
                    imageVector = Icons.Rounded.MusicNote,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onPrimaryContainer,
                    modifier = Modifier.size(70.dp),
                )
            }

            if (showBuffering) {
                Box(
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .padding(9.dp)
                        .size(30.dp)
                        .background(Color(0x8C000000), CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    CircularProgressIndicator(
                        color = Color.White,
                        strokeWidth = 2.dp,
                        modifier = Modifier.size(17.dp),
                    )
                }
            }
        }
    }

    @Composable
    fun TrackInfo() {
        Text(
            text = tagTitle ?: currentName,
            style = MaterialTheme.typography.titleLarge,
            textAlign = TextAlign.Center,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
        Spacer(Modifier.height(4.dp))
        Text(
            // Artist and album when the file carries them; otherwise say what we
            // know for certain — the container and how it is being played.
            text = listOfNotNull(tagArtist, tagAlbum)
                .takeIf { it.isNotEmpty() }
                ?.joinToString(" · ")
                ?: if (kind == MediaKind.VIDEO) {
                    t(R.string.player_audio_mode_subtitle, MediaTypes.labelOf(currentName))
                } else {
                    t(R.string.player_streaming_decryption, MediaTypes.labelOf(currentName))
                },
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }

    @Composable
    fun SeekArea() {
        Slider(
            value = shownPosition.toFloat().coerceIn(0f, sliderMax),
            onValueChange = {
                isDragging = true
                dragValue = it
            },
            onValueChangeFinished = {
                controller?.seekTo(dragValue.toLong())
                isDragging = false
            },
            valueRange = 0f..sliderMax,
            modifier = Modifier.fillMaxWidth(),
        )

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = formatDuration(shownPosition),
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Text(
                text = formatDuration(durationMs),
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }

    @Composable
    fun TransportRow() {
        Row(verticalAlignment = Alignment.CenterVertically) {
            FilledIconButton(
                onClick = { playPrevious() },
                enabled = playlist.size > 1,
                modifier = Modifier.size(48.dp),
            ) {
                Icon(Icons.Rounded.SkipPrevious, contentDescription = t(R.string.player_previous2))
            }

            Spacer(Modifier.width(8.dp))

            FilledIconButton(
                onClick = {
                    controller?.let { player ->
                        player.seekTo((player.currentPosition - 10_000).coerceAtLeast(0L))
                    }
                },
                modifier = Modifier.size(48.dp),
            ) {
                Icon(Icons.Rounded.Replay10, contentDescription = t(R.string.player_back10_s))
            }

            Spacer(Modifier.width(8.dp))

            FilledIconButton(
                onClick = {
                    controller?.let { player ->
                        if (player.isPlaying) player.pause() else player.play()
                    }
                },
                modifier = Modifier.size(70.dp),
            ) {
                Icon(
                    imageVector = if (isPlaying) Icons.Rounded.Pause else Icons.Rounded.PlayArrow,
                    contentDescription = if (isPlaying) t(R.string.components_pause) else t(R.string.components_playback),
                    modifier = Modifier.size(34.dp),
                )
            }

            Spacer(Modifier.width(8.dp))

            FilledIconButton(
                onClick = {
                    controller?.let { player ->
                        val duration = player.duration
                        val target = player.currentPosition + 10_000
                        player.seekTo(if (duration > 0) target.coerceAtMost(duration) else target)
                    }
                },
                modifier = Modifier.size(48.dp),
            ) {
                Icon(Icons.Rounded.Forward10, contentDescription = t(R.string.player_forward10_s))
            }

            Spacer(Modifier.width(8.dp))

            FilledIconButton(
                onClick = { playNext() },
                enabled = playlist.size > 1,
                modifier = Modifier.size(48.dp),
            ) {
                Icon(Icons.Rounded.SkipNext, contentDescription = t(R.string.components_next))
            }
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background)
            .statusBarsPadding()
            .padding(horizontal = 24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = onBack) {
                Icon(Icons.Rounded.ArrowBack, contentDescription = t(R.string.components_back))
            }
            Spacer(Modifier.weight(1f))
            if (onOpenVideo != null) {
                IconButton(
                    onClick = {
                        // Hand the sound back to the picture, at the same spot.
                        // The session is stopped first: the video player starts
                        // its own stream, and two of them would sound at once.
                        val position = controller?.currentPosition?.coerceAtLeast(0L) ?: 0L
                        // The track that is on now, which may not be the one this
                        // screen was opened with after skipping forward.
                        val target = currentUri ?: uri
                        val trackName = currentName
                        controller?.run {
                            stop()
                            clearMediaItems()
                        }
                        onOpenVideo(target, trackName, position)
                    },
                ) {
                    Icon(
                        Icons.Rounded.Videocam,
                        contentDescription = t(R.string.player_audio_mode_exit),
                    )
                }
            }
            if (playlist.size > 1) {
                IconButton(onClick = { showPlaylist = true }) {
                    Icon(Icons.Rounded.PlaylistPlay, contentDescription = t(R.string.components_playlist))
                }
            }
            IconButton(
                // One button cycling through four playback orders:
                // sequential → repeat-all → repeat-one → shuffle → sequential.
                onClick = {
                    when {
                        !shuffleEnabled && repeatMode == Player.REPEAT_MODE_OFF ->
                            repeatMode = Player.REPEAT_MODE_ALL

                        !shuffleEnabled && repeatMode == Player.REPEAT_MODE_ALL ->
                            repeatMode = Player.REPEAT_MODE_ONE

                        !shuffleEnabled && repeatMode == Player.REPEAT_MODE_ONE -> {
                            shuffleEnabled = true
                            controller?.shuffleModeEnabled = true
                        }

                        else -> {
                            shuffleEnabled = false
                            controller?.shuffleModeEnabled = false
                            repeatMode = Player.REPEAT_MODE_OFF
                        }
                    }
                    if (!shuffleEnabled) controller?.repeatMode = repeatMode
                }
            ) {
                Icon(
                    imageVector = when {
                        shuffleEnabled -> Icons.Rounded.Shuffle
                        repeatMode == Player.REPEAT_MODE_ONE -> Icons.Rounded.RepeatOne
                        else -> Icons.Rounded.Repeat
                    },
                    contentDescription = when {
                        shuffleEnabled -> t(R.string.player_shuffle)
                        repeatMode == Player.REPEAT_MODE_ONE -> t(R.string.player_repeat_one)
                        repeatMode == Player.REPEAT_MODE_ALL -> t(R.string.player_repeat_playlist)
                        else -> t(R.string.player_play_order)
                    },
                    tint = if (shuffleEnabled || repeatMode != Player.REPEAT_MODE_OFF) {
                        MaterialTheme.colorScheme.primary
                    } else {
                        MaterialTheme.colorScheme.onSurfaceVariant
                    },
                )
            }
        }

        if (isLandscape) {
            // Cover, track info and transport on the left; lyrics fill the rest.
            // A video borrows the same panel for its subtitles.
            Row(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
            ) {
                Column(
                    modifier = Modifier
                        .weight(0.42f)
                        .fillMaxHeight()
                        .verticalScroll(rememberScrollState()),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.Center,
                ) {
                    CoverArt(modifier = Modifier.fillMaxWidth(0.75f).aspectRatio(1f))
                    Spacer(Modifier.height(12.dp))
                    TrackInfo()
                    Spacer(Modifier.height(10.dp))
                    SeekArea()
                    Spacer(Modifier.height(12.dp))
                    TransportRow()
                }
                Spacer(Modifier.width(18.dp))
                LyricsBox(
                    lyrics = lyrics,
                    currentIndex = currentLyricIndex,
                    synced = syncedLyrics,
                    loading = lyricsLoading,
                    onSeek = { controller?.seekTo(it) },
                    modifier = Modifier
                        .weight(0.58f)
                        .fillMaxHeight()
                        // Keep the card's bottom edge clear of the screen edge.
                        .padding(bottom = 28.dp),
                    emptyText = emptyPanelText(),
                )
            }
        } else {
            Spacer(Modifier.height(8.dp))

            CoverArt(modifier = Modifier.fillMaxWidth(0.52f).aspectRatio(1f))

        Spacer(Modifier.height(18.dp))

        TrackInfo()

        Spacer(Modifier.height(10.dp))

        LyricsBox(
            lyrics = lyrics,
            currentIndex = currentLyricIndex,
            synced = syncedLyrics,
            loading = lyricsLoading,
            onSeek = { controller?.seekTo(it) },
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
            emptyText = emptyPanelText(),
        )

        Spacer(Modifier.height(6.dp))

        SeekArea()

        Spacer(Modifier.height(12.dp))

        TransportRow()

        Spacer(Modifier.height(30.dp))
        }
    }

    playbackError?.let { message ->
        PlaybackErrorOverlay(
            message = message,
            onRetry = {
                playbackError = null
                controller?.prepare()
            },
            onBack = onBack,
        )
    }

    if (showPlaylist) {
        PlaylistSheet(
            items = playlist,
            currentIndex = playlistIndex,
            unit = t(
                if (kind == MediaKind.VIDEO) R.string.player_items else R.string.player_tracks
            ),
            onSelect = { item ->
                playItem(item)
                showPlaylist = false
            },
            onDismiss = { showPlaylist = false },
        )
    }
}

/** How many queue entries have their tags read at once during backfill. */
private const val TAG_PREFETCH_BATCH = 4

/** How long buffering must last before the loading indicator appears. */
private const val BUFFER_GRACE_MS = 350L

/** Debug tracing for the tag pipeline; stripped from release builds. */
private fun trace(message: String) {
    if (BuildConfig.DEBUG) Log.d("SakuraFlow", message)
}

// ── Lyrics ────────────────────────────────────────────────────────────

/** Duration for line size/alpha animations. */
private val lyricTransition = tween<Float>(durationMillis = 300, easing = FastOutSlowInEasing)

/**
 * Fixed metrics for every lyric row. With both constant, an item's height is
 * exactly `lineHeight + 2 * vPadding` — the centring scroll computes it
 * directly instead of measuring laid-out items.
 */
private val LYRIC_LINE_HEIGHT = 34.sp
private val LYRIC_V_PADDING = 10.dp

/**
 * Self-contained lyrics panel: auto-scrolls to keep the current line centred,
 * pauses when the user scrolls manually (shows a "back to current" chip),
 * and resumes auto-scroll after 3 s of inactivity.
 */
@Composable
private fun LyricsBox(
    lyrics: List<LyricLine>,
    currentIndex: Int,
    synced: Boolean,
    loading: Boolean,
    onSeek: (Long) -> Unit,
    modifier: Modifier = Modifier,
    // A video reuses this panel for its subtitles, so the empty state has to
    // name what was actually looked for.
    emptyText: String = t(R.string.player_lyrics_found),
) {
    val listState = rememberLazyListState()
    var viewportPx by remember { mutableIntStateOf(0) }
    val density = LocalDensity.current

    // ── user-scroll detection ──────────────────────────────────────
    var userScrolling by remember { mutableStateOf(false) }
    var autoScrolling by remember { mutableStateOf(false) }

    // snapshotFlow watches the lazy-list scroll state; when it is
    // scrolling and we did NOT trigger it ourselves, the user is dragging.
    LaunchedEffect(listState) {
        snapshotFlow { listState.isScrollInProgress }
            .collect { scrolling ->
                if (scrolling && !autoScrolling) userScrolling = true
            }
    }

    // ── auto-scroll: keep the current line centred ─────────────────
    // Line heights are FIXED (see LyricLineRow), so the item height is
    // computable directly — no two-phase measuring. scrollToItem's offset
    // is signed: positive scrolls the item UP (forward), so +half puts the
    // line's centre exactly on the viewport centre.
    LaunchedEffect(currentIndex, viewportPx, userScrolling) {
        if (currentIndex >= 0 && viewportPx > 0 && !userScrolling) {
            autoScrolling = true
            val itemHeightPx = with(density) {
                (LYRIC_LINE_HEIGHT.toPx() + LYRIC_V_PADDING.toPx() * 2).roundToInt()
            }
            listState.animateScrollToItem(currentIndex, itemHeightPx / 2)
            autoScrolling = false
        }
    }

    // ── resume auto-scroll after 3 s of inactivity ────────────────
    LaunchedEffect(userScrolling) {
        if (userScrolling) {
            delay(3000)
            userScrolling = false
        }
    }

    // ── UI ─────────────────────────────────────────────────────────
    Box(
        modifier = modifier
            .clip(MaterialTheme.shapes.large)
            .background(MaterialTheme.colorScheme.surfaceContainerLow)
            .onSizeChanged { viewportPx = it.height },
    ) {
        when {
            loading -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Text(
                    t(R.string.player_reading_lyrics),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            lyrics.isEmpty() -> Column(
                Modifier.fillMaxSize(),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                Icon(
                    Icons.Rounded.Lyrics, null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(28.dp),
                )
                Spacer(Modifier.height(10.dp))
                Text(
                    emptyText,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            else -> {
                val halfViewport = with(density) { (viewportPx / 2).toDp() }
                LazyColumn(
                    state = listState,
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(vertical = halfViewport),
                ) {
                    itemsIndexed(lyrics) { index, line ->
                        val distance = if (synced) abs(index - currentIndex) else 0
                        LyricLineRow(
                            text = line.text,
                            timeMs = line.timeMs,
                            distance = distance,
                            synced = synced,
                            onClick = { if (line.timeMs > 0L) onSeek(line.timeMs) },
                        )
                    }
                }

                // Edge fades so lines blend into the card at top & bottom.
                LyricFade(MaterialTheme.colorScheme.surfaceContainerLow)

                // "Back to current" chip when user has scrolled away.
                if (userScrolling && currentIndex >= 0) {
                    FilledTonalButton(
                        onClick = { userScrolling = false },
                        modifier = Modifier
                            .align(Alignment.BottomEnd)
                            .padding(end = 16.dp, bottom = 16.dp),
                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 6.dp),
                    ) {
                        Icon(
                            Icons.Rounded.ExpandMore, null,
                            modifier = Modifier.size(16.dp),
                        )
                        Spacer(Modifier.width(4.dp))
                        Text(t(R.string.player_back_current), style = MaterialTheme.typography.labelSmall)
                    }
                }
            }
        }
    }
}

/**
 * A single lyric line. Its visual weight is determined by [distance] from
 * the currently playing line — closer lines are larger and more opaque,
 * farther ones recede. The formula is continuous so the list feels like
 * one surface that comes into focus at the centre.
 */
@Composable
private fun LyricLineRow(
    text: String,
    timeMs: Long,
    distance: Int,
    synced: Boolean,
    onClick: () -> Unit,
) {
    val isCurrent = distance == 0

    // Continuous decay curves — no hard "when" branches.
    // size: 22 sp at d=0 → 16 sp asymptotically
    // alpha: 1.0  at d=0 → 0.2 asymptotically
    val targetSize = if (!synced) 16f else 16f + 6f / (1f + distance * 1.5f)
    val targetAlpha = if (!synced) 1f else max(0.2f, 1f / (1f + distance * 0.8f))

    val size by animateFloatAsState(targetSize, lyricTransition, label = "lyricSize")
    val alpha by animateFloatAsState(targetAlpha, lyricTransition, label = "lyricAlpha")
    val colour by animateColorAsState(
        targetValue = if (isCurrent) MaterialTheme.colorScheme.primary
                      else MaterialTheme.colorScheme.onSurfaceVariant,
        animationSpec = tween(300),
        label = "lyricColour",
    )

    Text(
        text = text,
        fontSize = size.sp,
        // Fixed line height for every row, current or not. A changing one
        // would make rows resize as the focus moves and the list would
        // twitch; a fixed one also makes each item's height exactly
        // predictable, which the centring math relies on.
        lineHeight = LYRIC_LINE_HEIGHT,
        fontWeight = if (isCurrent) FontWeight.Bold else FontWeight.Normal,
        color = colour,
        textAlign = TextAlign.Center,
        // Trim.Both crops Android's font padding above and below the line,
        // so the rendered height matches this lineHeight exactly.
        style = TextStyle(
            lineHeightStyle = LineHeightStyle(
                alignment = LineHeightStyle.Alignment.Center,
                trim = LineHeightStyle.Trim.Both,
            ),
        ),
        modifier = Modifier
            .fillMaxWidth()
            .clickable(enabled = synced && timeMs > 0L, onClick = onClick)
            .padding(vertical = LYRIC_V_PADDING, horizontal = 16.dp)
            .graphicsLayer { this.alpha = alpha },
    )
}

/** Fades the top and bottom edges of the lyrics card into its background. */
@Composable
private fun BoxScope.LyricFade(colour: Color) {
    Box(
        modifier = Modifier
            .align(Alignment.TopCenter)
            .fillMaxWidth()
            .height(50.dp)
            .background(Brush.verticalGradient(listOf(colour, Color.Transparent))),
    )
    Box(
        modifier = Modifier
            .align(Alignment.BottomCenter)
            .fillMaxWidth()
            .height(50.dp)
            .background(Brush.verticalGradient(listOf(Color.Transparent, colour))),
    )
}
