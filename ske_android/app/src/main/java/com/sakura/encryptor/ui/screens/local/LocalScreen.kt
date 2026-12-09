package com.sakura.encryptor.ui.screens.local

import com.sakura.encryptor.R
import com.sakura.encryptor.ui.i18n.t

import android.content.Intent
import android.net.Uri
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import com.sakura.encryptor.core.player.MetadataReader
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items as gridItems
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.FolderOpen
import androidx.compose.material.icons.rounded.Image
import androidx.compose.material.icons.rounded.InsertDriveFile
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.Movie
import androidx.compose.material.icons.rounded.MusicNote
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.launch
import com.sakura.encryptor.core.local.LocalSkeStore
import com.sakura.encryptor.core.media.PreviewCache
import com.sakura.encryptor.core.player.MediaKind
import com.sakura.encryptor.core.player.MediaTypes
import com.sakura.encryptor.ui.appContainer
import com.sakura.encryptor.ui.components.LoadingState
import com.sakura.encryptor.ui.components.LocalUnlockDialog
import com.sakura.encryptor.ui.components.MediaTile
import com.sakura.encryptor.ui.components.SakuraTopBar
import com.sakura.encryptor.ui.components.StateMessage
import com.sakura.encryptor.ui.components.TaskProgressDialog
import com.sakura.encryptor.ui.components.TileBadges
import com.sakura.encryptor.ui.components.ViewModeToggle
import com.sakura.encryptor.ui.navigation.PlaybackSource
import com.sakura.encryptor.ui.rememberAppViewModel
import com.sakura.encryptor.ui.util.formatBytes

/**
 * Local file browser: lists a folder, plays encrypted media and exports
 * decrypted copies. Creating new `.ske` files lives on its own screen.
 */
@Composable
fun LocalScreen(
    onOpenPlayer: (uri: String, displayName: String, source: PlaybackSource, dir: String, kind: MediaKind?) -> Unit,
    onOpenDrawer: () -> Unit,
) {
    val context = LocalContext.current

    // Hoisted above the LazyColumn branch so the scroll position survives the
    // list leaving the composition while data reloads (same as BrowseScreen).
    val listState = rememberLazyListState()
    val gridState = rememberLazyGridState()
    val viewModel = rememberAppViewModel { container ->
        LocalViewModel(
            store = container.localSkeStore,
            settings = container.settings,
            runner = container.cryptoTaskRunner,
            localVault = container.localVault,
            keyStore = container.keyStore,
            notifications = container.cryptoNotifications,
            previews = container.previewLoader,
        )
    }

    val state by viewModel.state.collectAsStateWithLifecycle()
    val rememberDefault by viewModel.rememberDefault.collectAsStateWithLifecycle()
    val container = appContainer()
    val unlocked by container.localVault.isUnlockedFlow.collectAsStateWithLifecycle()

    // Remembered across launches: the next visit reuses the last choice.
    val grid by container.settings.gridView.collectAsStateWithLifecycle(initialValue = false)
    val scope = rememberCoroutineScope()

    var decryptTarget by remember { mutableStateOf<LocalSkeStore.LocalEntry?>(null) }
    var showUnlockDialog by remember { mutableStateOf(false) }

    // An action waiting for the vault to be unlocked first.
    var pendingAction by remember { mutableStateOf<(() -> Unit)?>(null) }

    // A file the user tried to play before unlocking; played once names resolve.
    var pendingPlay by remember { mutableStateOf<LocalSkeStore.LocalEntry?>(null) }

    val treePicker = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocumentTree(),
    ) { uri ->
        if (uri != null) {
            runCatching {
                context.contentResolver.takePersistableUriPermission(
                    uri,
                    Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
                )
            }
            viewModel.onTreeSelected(uri)
        }
    }

    LaunchedEffect(Unit) {
        viewModel.messages.collect { text ->
            Toast.makeText(context, text, Toast.LENGTH_SHORT).show()
        }
    }

    /**
     * Open [uri] as media, or report that it cannot be played.
     *
     * The kind is inferred from [displayName], which is only a guess: a container
     * whose name lost its extension is not "unsupported", it is a video whose
     * name no longer says so. For a `.ske` the container stores its own type, so
     * ask it before refusing. A plain file has nothing to ask, and its name is
     * all there is.
     */
    fun openAsMedia(uri: String, displayName: String, encrypted: Boolean) {
        // The probe's answer has to travel with the navigation. Passing only the
        // name would let the player re-derive "other" from it and open the video
        // screen for a picture — the bug this whole path exists to avoid.
        fun launch(kind: MediaKind?) =
            onOpenPlayer(uri, displayName, PlaybackSource.LOCAL, state.treeUri.orEmpty(), kind)

        val named = MediaTypes.kindOf(displayName)
        if (named != MediaKind.OTHER) {
            launch(null)
            return
        }
        if (!encrypted) {
            Toast.makeText(context, t(R.string.browse_playable_media_file, displayName), Toast.LENGTH_SHORT).show()
            return
        }
        scope.launch {
            val kind = withContext(Dispatchers.IO) {
                runCatching {
                    MetadataReader.kindOf(
                        container.cipherBlockSourceFactory,
                        Uri.parse(uri),
                        container.localVault.password.orEmpty(),
                    )
                }.getOrNull()
            }
            if (kind == null || kind == MediaKind.OTHER) {
                Toast.makeText(context, t(R.string.browse_playable_media_file, displayName), Toast.LENGTH_SHORT).show()
            } else {
                launch(kind)
            }
        }
    }

    // Once the names are decrypted, honour a queued playback.
    LaunchedEffect(state.displayNames, pendingPlay) {
        val target = pendingPlay ?: return@LaunchedEffect
        val resolved = state.displayNames[target.uri.toString()] ?: return@LaunchedEffect
        pendingPlay = null
        openAsMedia(target.uri.toString(), resolved, encrypted = true)
    }

    /** Runs [action] straight away when unlocked, otherwise asks for the password first. */
    fun requireUnlocked(action: () -> Unit) {
        if (unlocked) {
            action()
        } else {
            pendingAction = action
            showUnlockDialog = true
        }
    }

    /** Shared by the list row and the grid tile: play, or queue until unlocked. */
    fun openEntry(entry: LocalSkeStore.LocalEntry) {
        if (!entry.isSke) {
            openAsMedia(entry.uri.toString(), entry.name, encrypted = false)
            return
        }

        if (unlocked) {
            openAsMedia(entry.uri.toString(), viewModel.displayNameOf(entry), encrypted = true)
        } else {
            pendingPlay = entry
            showUnlockDialog = true
        }
    }

    val treeLabel = state.treeUri
        ?.let { Uri.decode(it).substringAfterLast(':').substringAfterLast('/') }
        ?.takeIf { it.isNotBlank() }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .statusBarsPadding(),
    ) {
        SakuraTopBar(
            title = t(R.string.local_local_files),
            subtitle = treeLabel ?: t(R.string.local_folder_chosen),
            onMenu = onOpenDrawer,
            actions = {
                if (state.entries.isNotEmpty()) {
                    ViewModeToggle(
                        grid = grid,
                        onToggle = { scope.launch { container.settings.setGridView(!grid) } },
                    )
                }
                if (state.treeUri != null) {
                    IconButton(onClick = viewModel::refresh) {
                        Icon(Icons.Rounded.Refresh, contentDescription = t(R.string.browse_refresh))
                    }
                }
                IconButton(onClick = { treePicker.launch(null) }) {
                    Icon(Icons.Rounded.FolderOpen, contentDescription = t(R.string.local_choose_folder2))
                }
            },
        )

        when {
            state.treeUri == null -> StateMessage(
                icon = Icons.Rounded.FolderOpen,
                title = t(R.string.local_choose_folder),
                message = t(R.string.local_grant_folder_play_media_ske_needs),
                actionLabel = t(R.string.local_choose_folder2),
                onAction = { treePicker.launch(null) },
            )

            state.isLoading -> LoadingState(t(R.string.local_scanning_folder))

            state.error != null -> StateMessage(
                icon = Icons.Rounded.FolderOpen,
                title = t(R.string.local_cannot_read_folder),
                message = state.error,
                actionLabel = t(R.string.local_choose_again),
                onAction = { treePicker.launch(null) },
            )

            state.entries.isEmpty() -> StateMessage(
                icon = Icons.Rounded.InsertDriveFile,
                title = t(R.string.local_folder_empty),
                message = t(R.string.local_files_here_yet_encrypt_new_files),
            )

            else -> if (grid) {
                LazyVerticalGrid(
                    columns = GridCells.Adaptive(104.dp),
                    state = gridState,
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (!unlocked) {
                        item(span = { GridItemSpan(maxLineSpan) }) {
                            UnlockHintCard(onUnlock = { showUnlockDialog = true })
                        }
                    }

                    gridItems(items = state.entries, key = { it.uri.toString() }) { entry ->
                        val nameIsLocked = !unlocked && entry.isSke
                        val name = if (nameIsLocked) t(R.string.local_encrypted_file) else viewModel.displayNameOf(entry)

                        MediaTile(
                            name = name,
                            icon = iconFor(entry, name, nameIsLocked),
                            // The key carries the lock state, so unlocking
                            // re-runs the loader instead of reusing a miss.
                            cacheKey = PreviewCache.key(
                                identity = entry.uri.toString(),
                                unlocked = unlocked,
                            ),
                            loadPreview = { viewModel.previewOf(entry) },
                            onOpen = { openEntry(entry) },
                            onLongPress = {
                                if (entry.isSke) requireUnlocked { decryptTarget = entry }
                            },
                            badges = {
                                TileBadges(
                                    locked = entry.isSke,
                                    video = !nameIsLocked &&
                                        MediaTypes.kindOf(name) == MediaKind.VIDEO,
                                )
                            },
                        )
                    }
                }
            } else LazyColumn(state = listState, modifier = Modifier.fillMaxSize()) {
                if (!unlocked) {
                    item {
                        UnlockHintCard(onUnlock = { showUnlockDialog = true })
                    }
                }

                items(items = state.entries, key = { it.uri.toString() }) { entry ->
                    val nameIsLocked = !unlocked && entry.isSke

                    LocalFileRow(
                        entry = entry,
                        displayName = if (nameIsLocked) {
                            t(R.string.local_encrypted_file)
                        } else {
                            viewModel.displayNameOf(entry)
                        },
                        nameIsLocked = nameIsLocked,
                        onClick = { openEntry(entry) },
                        onLongClick = {
                            if (entry.isSke) {
                                requireUnlocked { decryptTarget = entry }
                            }
                        },
                    )
                    HorizontalDivider(
                        color = MaterialTheme.colorScheme.outlineVariant,
                        modifier = Modifier.padding(start = 76.dp),
                    )
                }
            }
        }
    }

    if (showUnlockDialog) {
        LocalUnlockDialog(
            initialRemember = rememberDefault,
            onDismiss = {
                showUnlockDialog = false
                pendingAction = null
                pendingPlay = null
            },
            onSubmit = { password, remember -> viewModel.unlock(password, remember) },
            onUnlocked = {
                showUnlockDialog = false
                viewModel.onUnlocked()
                pendingAction?.invoke()
                pendingAction = null
            },
        )
    }

    val progress = state.progress
    if (state.busy) {
        TaskProgressDialog(
            title = progress?.title ?: t(R.string.local_processing),
            detail = if (progress != null) {
                "${progress.fileName}  (${progress.index}/${progress.count})"
            } else {
                t(R.string.encrypt_preparing)
            },
            fraction = progress?.fraction ?: 0f,
            onSendToBackground = viewModel::cancelProgressUi,
        )
    }

    decryptTarget?.let { entry ->
        AlertDialog(
            onDismissRequest = { decryptTarget = null },
            title = { Text(t(R.string.local_decrypt_export)) },
            text = {
                Text(
                    t(R.string.local_decrypt_save_current_folder_n, viewModel.displayNameOf(entry)) +
                        t(R.string.local_note_decrypted_files_longer_protected)
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    viewModel.decrypt(listOf(entry.uri))
                    decryptTarget = null
                }) { Text(t(R.string.encrypt_decrypt)) }
            },
            dismissButton = {
                TextButton(onClick = { decryptTarget = null }) { Text(t(R.string.security_cancel)) }
            },
        )
    }
}

/** Inline banner shown while the local password has not been entered yet. */
@Composable
private fun UnlockHintCard(onUnlock: () -> Unit) {
    Surface(
        shape = MaterialTheme.shapes.large,
        color = MaterialTheme.colorScheme.primaryContainer,
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 10.dp),
    ) {
        Row(
            modifier = Modifier.padding(start = 14.dp, end = 6.dp, top = 10.dp, bottom = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(
                imageVector = Icons.Rounded.Lock,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.onPrimaryContainer,
                modifier = Modifier.size(19.dp),
            )
            Spacer(Modifier.width(10.dp))
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = t(R.string.local_local_password_entered),
                    style = MaterialTheme.typography.titleSmall,
                    color = MaterialTheme.colorScheme.onPrimaryContainer,
                )
                Text(
                    text = t(R.string.local_enter_reveal_filenames_play_password_remembered),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onPrimaryContainer,
                )
            }
            TextButton(onClick = onUnlock) { Text(t(R.string.local_enter_password)) }
        }
    }
}

@Composable
private fun LocalFileRow(
    entry: LocalSkeStore.LocalEntry,
    displayName: String,
    nameIsLocked: Boolean,
    onClick: () -> Unit,
    onLongClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .combinedClickable(onClick = onClick, onLongClick = onLongClick)
            .padding(horizontal = 16.dp, vertical = 11.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Surface(
            shape = MaterialTheme.shapes.medium,
            color = MaterialTheme.colorScheme.surfaceVariant,
            modifier = Modifier.size(46.dp),
        ) {
            Box(contentAlignment = Alignment.Center) {
                Icon(
                    imageVector = iconFor(entry, displayName, nameIsLocked),
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(22.dp),
                )
            }
        }

        Spacer(Modifier.width(14.dp))

        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = displayName,
                style = MaterialTheme.typography.bodyLarge,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Spacer(Modifier.height(2.dp))
            Text(
                text = when {
                    entry.isSke && nameIsLocked -> t(R.string.local_encrypted_file_unlock_required, formatBytes(entry.size))
                    entry.isSke -> t(R.string.local_encrypted_file2, formatBytes(entry.size))
                    entry.size > 0 -> "${MediaTypes.labelOf(displayName)} · ${formatBytes(entry.size)}"
                    else -> t(R.string.local_encrypted2)
                },
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
            )
        }

        if (entry.isSke) {
            Icon(
                imageVector = Icons.Rounded.Lock,
                contentDescription = t(R.string.local_encrypted),
                tint = if (nameIsLocked) {
                    MaterialTheme.colorScheme.onSurfaceVariant
                } else {
                    MaterialTheme.colorScheme.primary
                },
                modifier = Modifier.size(17.dp),
            )
        }
    }
}

private fun iconFor(
    entry: LocalSkeStore.LocalEntry,
    displayName: String,
    nameIsLocked: Boolean,
): ImageVector {
    if (entry.isSke) {
        if (nameIsLocked) return Icons.Rounded.Lock
        return when (MediaTypes.kindOf(displayName)) {
            MediaKind.VIDEO -> Icons.Rounded.Movie
            MediaKind.AUDIO -> Icons.Rounded.MusicNote
            MediaKind.IMAGE -> Icons.Rounded.Image
            MediaKind.OTHER -> Icons.Rounded.Lock
        }
    }
    return Icons.Rounded.InsertDriveFile
}
