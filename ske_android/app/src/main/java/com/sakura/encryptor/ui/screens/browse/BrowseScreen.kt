package com.sakura.encryptor.ui.screens.browse

import com.sakura.encryptor.R
import com.sakura.encryptor.ui.i18n.t

import android.Manifest
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items as gridItems
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.CloudOff
import androidx.compose.material.icons.rounded.CreateNewFolder
import androidx.compose.material.icons.automirrored.rounded.DriveFileMove
import androidx.compose.material.icons.rounded.Delete
import androidx.compose.material.icons.rounded.Download
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.Folder
import androidx.compose.material.icons.rounded.FolderOpen
import androidx.compose.material.icons.rounded.Image
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.InsertDriveFile
import androidx.compose.material.icons.rounded.MoreVert
import androidx.compose.material.icons.rounded.Movie
import androidx.compose.material.icons.rounded.MusicNote
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.SwapHoriz
import androidx.compose.material.icons.rounded.UploadFile
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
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
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import com.sakura.encryptor.core.alist.DecryptedEntry
import com.sakura.encryptor.core.media.PreviewCache
import com.sakura.encryptor.core.media.Streamability
import com.sakura.encryptor.core.player.MediaKind
import com.sakura.encryptor.core.player.MediaTypes
import com.sakura.encryptor.core.player.MetadataReader
import com.sakura.encryptor.ui.appContainer
import com.sakura.encryptor.ui.components.LoadingState
import com.sakura.encryptor.ui.components.MediaTile
import com.sakura.encryptor.ui.components.MetadataDialog
import com.sakura.encryptor.ui.components.MetadataState
import com.sakura.encryptor.ui.components.SakuraTopBar
import com.sakura.encryptor.ui.components.StateMessage
import com.sakura.encryptor.ui.components.TileBadges
import com.sakura.encryptor.ui.components.UnlockPanel
import com.sakura.encryptor.ui.components.ViewModeToggle
import com.sakura.encryptor.ui.navigation.PlaybackSource
import com.sakura.encryptor.ui.rememberAppViewModel
import com.sakura.encryptor.ui.util.formatBytes

@Composable
fun BrowseScreen(
    onOpenPlayer: (uri: String, displayName: String, source: PlaybackSource, dir: String, kind: MediaKind?) -> Unit,
    /** A video handed to the music session, where only the sound plays. */
    onOpenAudio: (uri: String, displayName: String, source: PlaybackSource, dir: String, kind: MediaKind?) -> Unit,
    onOpenDrawer: () -> Unit,
    onManageProfiles: () -> Unit,
    onGoLocal: () -> Unit,
) {
    val container = appContainer()
    val context = LocalContext.current
    val viewModel = rememberAppViewModel { c ->
        BrowseViewModel(
            repository = c.remoteRepository,
            vault = c.vault,
            downloadManager = c.downloadManager,
            runner = c.cryptoTaskRunner,
            uploadManager = c.uploadManager,
            profileRepository = c.profileRepository,
            cipherBlockSourceFactory = c.cipherBlockSourceFactory,
            previews = c.previewLoader,
            context = context,
        )
    }

    val state by viewModel.state.collectAsStateWithLifecycle()
    val moveState by viewModel.moveState.collectAsStateWithLifecycle()
    val breadcrumbs by viewModel.breadcrumbs.collectAsStateWithLifecycle()
    val profiles by viewModel.profiles.collectAsStateWithLifecycle()
    val activeProfileId by viewModel.activeProfileId.collectAsStateWithLifecycle()
    val rememberDefault by viewModel.rememberDefault.collectAsStateWithLifecycle()
    val unlocked by container.vault.isUnlockedFlow.collectAsStateWithLifecycle()
    val restoreFinished by container.vault.restoreFinished.collectAsStateWithLifecycle()
    val loggedIn by container.remoteRepository.isLoggedInFlow.collectAsStateWithLifecycle()

    // Hoisted out of the LazyColumn branch: while data reloads the list leaves
    // the composition, and a state held inside it would be rebuilt empty — the
    // position survived neither entering the player nor coming back. With the
    // state living here, the scroll position rides through reloads untouched.
    val listState = rememberLazyListState()
    val gridState = rememberLazyGridState()
    // Remembered across launches, and shared with the local screen.
    val grid by container.settings.gridView.collectAsStateWithLifecycle(initialValue = false)
    val scope = rememberCoroutineScope()

    val activeProfile = remember(profiles, activeProfileId) {
        profiles.firstOrNull { it.id == activeProfileId }
    }

    var showCreateDialog by remember { mutableStateOf(false) }
    var newFolderName by remember { mutableStateOf("") }
    var encryptNewFolderName by remember { mutableStateOf(true) }
    var renameTarget by remember { mutableStateOf<DecryptedEntry?>(null) }
    // Deleting cloud files is permanent and there is no undo, so the toolbar icon
    // only stages the selection; the actual delete waits for this dialog.
    var deleteTargets by remember { mutableStateOf<List<DecryptedEntry>>(emptyList()) }
    // The selected container's self-description, while its dialog is open.
    var metaState by remember { mutableStateOf<MetadataState?>(null) }

    // OpenList accounts protected by two-factor login ask for a one-time code
    // before the session can be established.
    var showOtpDialog by remember { mutableStateOf(false) }
    var otpCode by remember { mutableStateOf("") }

    // Downloads land in the shared Downloads folder (Download/SakuraEncryptor/).
    // Android 10+ writes through MediaStore and needs no permission; Android 9
    // and older need WRITE_EXTERNAL_STORAGE first, so the tap is parked here
    // until the prompt is answered.
    var pendingDownload by remember { mutableStateOf<List<DecryptedEntry>>(emptyList()) }

    val legacyWritePermission = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        val queued = pendingDownload
        pendingDownload = emptyList()
        if (queued.isNotEmpty()) {
            if (!granted) {
                Toast.makeText(context, t(R.string.browse_storage_permission_granted_files_saved_app), Toast.LENGTH_LONG).show()
            }
            // Runs either way: the manager falls back when the grant is missing.
            viewModel.download(queued)
        }
    }

    val startDownload: (List<DecryptedEntry>) -> Unit = { entries ->
        val needsGrant = Build.VERSION.SDK_INT <= Build.VERSION_CODES.P &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.WRITE_EXTERNAL_STORAGE) !=
            PackageManager.PERMISSION_GRANTED
        if (needsGrant) {
            pendingDownload = entries
            legacyWritePermission.launch(Manifest.permission.WRITE_EXTERNAL_STORAGE)
        } else {
            viewModel.download(entries)
        }
    }

    /**
     * Show what the selected container says about itself.
     *
     * The dialog opens with a spinner: the playback url has to be resolved and
     * the key derived before the first block can be decrypted, and neither is
     * cheap enough to do while the menu is still closing.
     */
    fun showMetadata(entry: DecryptedEntry) {
        val password = container.vault.password
        if (password.isNullOrEmpty()) {
            metaState = MetadataState(error = t(R.string.meta_no_key))
            return
        }
        metaState = MetadataState(loading = true)
        // Fixed here: the selection can be cleared, or the folder changed, while
        // the read is still running.
        val remotePath = "${state.path.trimEnd('/')}/${entry.raw.name}"
        scope.launch {
            metaState = withContext(Dispatchers.IO) {
                runCatching {
                    val (url, size) = container.remoteRepository.resolveRemote(remotePath)
                    // The listing already knows the length; seeding it saves the
                    // reader a probe round trip.
                    container.cipherBlockSourceFactory.rememberSize(url, size)
                    val result = MetadataReader.read(
                        sourceFactory = container.skeDataSourceFactory.blockSourceFactory(),
                        uri = Uri.parse(url),
                        password = password,
                        displayName = entry.displayName,
                    )
                    MetadataState(
                        stored = result.stored,
                        currentName = result.currentName,
                        currentSize = result.currentSize,
                        currentType = result.currentType,
                    )
                }.getOrElse { err ->
                    MetadataState(error = err.message ?: err.javaClass.simpleName)
                }
            }
        }
    }

    // Uploads: pick local documents first, then confirm (and choose whether to
    // encrypt) in a dialog, mirroring the web client's flow.
    var pendingUpload by remember { mutableStateOf<List<Uri>>(emptyList()) }
    var pendingNames by remember { mutableStateOf<List<String>>(emptyList()) }
    var encryptUpload by remember { mutableStateOf(true) }
    /** Sources the probe flagged, with the verdict the plan will read. */
    var pendingIssues by remember {
        mutableStateOf<Map<Uri, Streamability.Verdict>>(emptyMap())
    }
    /** The subset the user agreed to re-encode. */
    var pendingTranscode by remember { mutableStateOf<Set<Uri>>(emptySet()) }
    var probingUpload by remember { mutableStateOf(false) }

    val uploadPicker = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenMultipleDocuments(),
    ) { uris ->
        if (uris.isNotEmpty()) {
            encryptUpload = true
            pendingNames = viewModel.suggestedUploadNames(uris)
            pendingUpload = uris
            pendingIssues = emptyMap()
            pendingTranscode = emptySet()
            // Probing reads every video with a demuxer, so it happens off the
            // main thread and only for the videos in the selection.
            probingUpload = true
            scope.launch {
                val issues = withContext(Dispatchers.IO) { viewModel.inspectForUpload(uris) }
                pendingIssues = issues
                // Files that cannot stream are the ones the user came here to
                // fix, so they start switched on; a healthy file is never
                // re-encoded by default.
                pendingTranscode = issues.keys
                probingUpload = false
            }
        }
    }

    // Re-list whenever the vault, the profile or the AList session changes.
    LaunchedEffect(activeProfileId, unlocked, loggedIn) { viewModel.syncSession() }

    LaunchedEffect(Unit) {
        viewModel.events.collect { event ->
            when (event) {
                is BrowseViewModel.Event.OpenPlayer ->
                    if (event.audioOnly) {
                        onOpenAudio(event.uri, event.name, event.source, state.path, event.kind)
                    } else {
                        onOpenPlayer(event.uri, event.name, event.source, state.path, event.kind)
                    }

                is BrowseViewModel.Event.Message ->
                    Toast.makeText(context, event.text, Toast.LENGTH_SHORT).show()

                is BrowseViewModel.Event.NeedOtp -> {
                    otpCode = ""
                    showOtpDialog = true
                }
            }
        }
    }

    val ready = unlocked && loggedIn

    BackHandler(enabled = ready && state.inSelectionMode) { viewModel.clearSelection() }
    BackHandler(enabled = ready && !state.inSelectionMode && state.path != "/") { viewModel.goUp() }

    val goUpAction: (() -> Unit)? = if (ready && state.path != "/") {
        { viewModel.goUp() }
    } else {
        null
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .statusBarsPadding(),
    ) {
        SakuraTopBar(
            title = when {
                state.inSelectionMode -> t(R.string.browse_item_selected, state.selected.size)
                !ready -> activeProfile?.name ?: t(R.string.browse_cloud_library)
                state.path == "/" -> activeProfile?.name ?: t(R.string.browse_cloud_library)
                // Use the decrypted folder name, never the encrypted path segment.
                else -> breadcrumbs.lastOrNull()?.second ?: activeProfile?.name ?: t(R.string.browse_cloud_library)
            },
            subtitle = when {
                !ready -> t(R.string.browse_connected2)
                else -> breadcrumbs.joinToString(" / ") { it.second }.ifBlank { "/" }
            },
            onBack = if (state.inSelectionMode) viewModel::clearSelection else goUpAction,
            onMenu = onOpenDrawer,
            actions = {
                if (ready && state.inSelectionMode) {
                    val selectedEntries = state.entries.filter { it.raw.name in state.selected }
                    val single = selectedEntries.singleOrNull()

                    // Ordered by how often it is wanted; the bar keeps what fits
                    // and the rest stays one tap away in the overflow menu.
                    val actions = buildList {
                        if (single != null) {
                            add(
                                TopBarAction(
                                    icon = Icons.Rounded.Edit,
                                    label = t(R.string.browse_rename),
                                    onClick = { renameTarget = single },
                                )
                            )
                            // Only a container has a stored block to compare with.
                            if (single.isSke) {
                                add(
                                    TopBarAction(
                                        icon = Icons.Rounded.Info,
                                        label = t(R.string.meta_action),
                                        onClick = { showMetadata(single) },
                                    )
                                )
                            }
                            // A video can be listened to instead of watched;
                            // the music session keeps it playing in the background.
                            if (!single.isDir &&
                                MediaTypes.kindOf(single.displayName) == MediaKind.VIDEO
                            ) {
                                add(
                                    TopBarAction(
                                        icon = Icons.Rounded.MusicNote,
                                        label = t(R.string.browse_play_as_audio),
                                        onClick = { viewModel.playAsAudio(single) },
                                    )
                                )
                            }
                        }
                        add(
                            TopBarAction(
                                icon = Icons.Rounded.Download,
                                label = t(R.string.browse_download),
                                onClick = { startDownload(selectedEntries) },
                            )
                        )
                        add(
                            TopBarAction(
                                icon = Icons.AutoMirrored.Rounded.DriveFileMove,
                                label = t(R.string.browse_move),
                                onClick = { viewModel.startMove(selectedEntries) },
                            )
                        )
                        add(
                            TopBarAction(
                                icon = Icons.Rounded.Delete,
                                label = t(R.string.browse_delete),
                                onClick = { deleteTargets = selectedEntries },
                            )
                        )
                    }
                    AdaptiveActionRow(actions)
                } else if (ready) {
                    if (state.entries.isNotEmpty()) {
                        ViewModeToggle(
                            grid = grid,
                            onToggle = { scope.launch { container.settings.setGridView(!grid) } },
                        )
                    }
                    IconButton(onClick = viewModel::refresh) {
                        Icon(Icons.Rounded.Refresh, contentDescription = t(R.string.browse_refresh))
                    }
                    IconButton(onClick = { showCreateDialog = true }) {
                        Icon(Icons.Rounded.CreateNewFolder, contentDescription = t(R.string.browse_new_folder))
                    }
                    IconButton(onClick = onManageProfiles) {
                        Icon(Icons.Rounded.SwapHoriz, contentDescription = t(R.string.browse_switch_profile))
                    }
                } else if (profiles.isNotEmpty()) {
                    IconButton(onClick = onManageProfiles) {
                        Icon(Icons.Rounded.SwapHoriz, contentDescription = t(R.string.browse_manage_profiles))
                    }
                }
            },
        )

        if (ready && state.isRefreshing) {
            LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
        }

        when {
            // Still trying a remembered password: avoid flashing the prompt.
            !restoreFinished && !unlocked -> LoadingState(t(R.string.browse_preparing))

            activeProfile == null -> StateMessage(
                icon = Icons.Rounded.Add,
                title = if (profiles.isEmpty()) t(R.string.browse_cloud_profiles_yet) else t(R.string.browse_cloud_profile_selected),
                message = t(R.string.browse_add_a_list_open_list_profile_browse_encrypted),
                actionLabel = t(R.string.browse_manage_profiles),
                onAction = onManageProfiles,
            )

            !unlocked -> UnlockPanel(
                title = t(R.string.browse_enter_password, activeProfile.name),
                message = t(R.string.browse_every_cloud_profile_own_encryption_password),
                initialRemember = rememberDefault,
                onSubmit = { password, remember -> viewModel.unlockActive(password, remember) },
                onUnlocked = { viewModel.syncSession() },
                secondaryAction = {
                    TextButton(onClick = onManageProfiles) { Text(t(R.string.browse_switch_edit_profiles)) }
                },
            )

            !loggedIn -> StateMessage(
                icon = Icons.Rounded.CloudOff,
                title = t(R.string.browse_connected, activeProfile.name),
                message = if (activeProfile.canAutoLogin) {
                    t(R.string.browse_tap_connect_sign_saved_account, activeProfile.remoteProvider.label)
                } else {
                    t(R.string.browse_profile_saved_login_password_fill_first)
                },
                actionLabel = t(R.string.browse_connect),
                onAction = { viewModel.connectActive() },
            )

            else -> Box(modifier = Modifier.weight(1f)) {
                when {
                    state.isLoading -> LoadingState(t(R.string.browse_reading_encrypted_folder))

                    state.error != null -> StateMessage(
                        icon = Icons.Rounded.CloudOff,
                        title = t(R.string.browse_cannot_load_folder),
                        message = state.error,
                        actionLabel = t(R.string.components_retry),
                        onAction = viewModel::refresh,
                    )

                    state.entries.isEmpty() -> StateMessage(
                        icon = Icons.Rounded.FolderOpen,
                        title = t(R.string.browse_nothing_here),
                        message = t(R.string.browse_files_folder_encrypted_files_been_uploaded),
                    )

                    else -> if (grid) {
                        LazyVerticalGrid(
                            columns = GridCells.Adaptive(104.dp),
                            state = gridState,
                            modifier = Modifier.fillMaxSize(),
                            contentPadding = PaddingValues(
                                start = 12.dp,
                                end = 12.dp,
                                top = 8.dp,
                                // Clears the upload FAB so the last row stays reachable.
                                bottom = 88.dp,
                            ),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            gridItems(items = state.entries, key = { it.raw.name }) { entry ->
                                val kind = MediaTypes.kindOf(entry.displayName)
                                MediaTile(
                                    name = entry.displayName,
                                    icon = iconFor(entry, kind),
                                    // Unlock state is part of the key so the
                                    // tile retries once the password is known.
                                    cacheKey = PreviewCache.key(
                                        identity = "${state.path.trimEnd('/')}/${entry.raw.name}",
                                        unlocked = unlocked && entry.isSke,
                                    ),
                                    loadPreview = { viewModel.previewOf(entry) },
                                    isSelected = entry.raw.name in state.selected,
                                    onOpen = {
                                        if (state.inSelectionMode) {
                                            viewModel.toggleSelection(entry.raw.name)
                                        } else if (entry.isDir) {
                                            viewModel.openFolder(entry)
                                        } else {
                                            viewModel.play(entry)
                                        }
                                    },
                                    onLongPress = { viewModel.toggleSelection(entry.raw.name) },
                                    badges = {
                                        TileBadges(
                                            locked = entry.isSke,
                                            video = kind == MediaKind.VIDEO,
                                            sizeText = if (!entry.isDir && entry.size > 0) {
                                                formatBytes(entry.size)
                                            } else {
                                                null
                                            },
                                        )
                                    },
                                )
                            }
                        }
                    } else LazyColumn(
                        state = listState,
                        modifier = Modifier.fillMaxSize(),
                        // Clears the upload FAB so the last row stays reachable.
                        contentPadding = PaddingValues(bottom = 88.dp),
                    ) {
                        items(
                            items = state.entries,
                            key = { it.raw.name },
                        ) { entry ->
                            FileRow(
                                entry = entry,
                                isSelected = entry.raw.name in state.selected,
                                onClick = {
                                    if (state.inSelectionMode) {
                                        viewModel.toggleSelection(entry.raw.name)
                                    } else if (entry.isDir) {
                                        viewModel.openFolder(entry)
                                    } else {
                                        viewModel.play(entry)
                                    }
                                },
                                onLongClick = { viewModel.toggleSelection(entry.raw.name) },
                            )
                            HorizontalDivider(
                                color = MaterialTheme.colorScheme.outlineVariant,
                                modifier = Modifier.padding(start = 76.dp),
                            )
                        }
                    }
                }

                if (state.isPreparing) {
                    Box(
                        modifier = Modifier.fillMaxSize(),
                        contentAlignment = Alignment.Center,
                    ) {
                        Surface(
                            shape = MaterialTheme.shapes.large,
                            color = MaterialTheme.colorScheme.surface,
                            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                        ) {
                            LoadingState(t(R.string.browse_getting_decryption_url))
                        }
                    }
                }

                // Upload is the one action the listing itself can host, so it
                // floats over the grid instead of crowding the top bar.
                if (!state.inSelectionMode && !state.isLoading && state.error == null) {
                    FloatingActionButton(
                        onClick = { uploadPicker.launch(arrayOf("*/*")) },
                        shape = MaterialTheme.shapes.large,
                        modifier = Modifier
                            .align(Alignment.BottomEnd)
                            .padding(20.dp),
                    ) {
                        Icon(Icons.Rounded.UploadFile, contentDescription = t(R.string.browse_upload))
                    }
                }
            }
        }

        // Local users should never feel stuck on this tab.
        if (activeProfile == null || !unlocked) {
            Box(
                modifier = Modifier.padding(horizontal = 20.dp, vertical = 8.dp),
                contentAlignment = Alignment.Center,
            ) {
                TextButton(onClick = onGoLocal) { Text(t(R.string.browse_only_want_local_files_go_local)) }
            }
        }
    }

    metaState?.let { state ->
        MetadataDialog(state = state, onDismiss = { metaState = null })
    }

    renameTarget?.let { entry ->
        RenameDialog(
            entry = entry,
            onDismiss = { renameTarget = null },
            onConfirm = { newName, encryptName ->
                viewModel.rename(entry, newName, encryptName)
                renameTarget = null
            },
        )
    }

    if (deleteTargets.isNotEmpty()) {
        val single = deleteTargets.singleOrNull()
        val hasFolder = deleteTargets.any { it.isDir }

        AlertDialog(
            onDismissRequest = { deleteTargets = emptyList() },
            title = {
                Text(
                    if (single != null) {
                        if (single.isDir) t(R.string.browse_delete_folder) else t(R.string.browse_delete_file)
                    } else {
                        t(R.string.browse_delete_item, deleteTargets.size)
                    }
                )
            },
            text = {
                Text(
                    buildString {
                        // Name what goes away: with decrypted names shown in the
                        // list, "所选项目" would be harder to check than the name.
                        if (single != null) {
                            append(t(R.string.browse_permanently_delete, single.displayName))
                            if (single.isDir) append(t(R.string.browse_all_contents))
                        } else {
                            append(t(R.string.browse_permanently_delete_selected_item, deleteTargets.size))
                            if (hasFolder) append(t(R.string.browse_everything_inside_folder_deleted_too))
                        }
                        append(t(R.string.browse_cloud_data_cannot_recovered_once_deleted))
                    }
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    viewModel.delete(deleteTargets)
                    deleteTargets = emptyList()
                }) { Text(t(R.string.browse_delete)) }
            },
            dismissButton = {
                TextButton(onClick = { deleteTargets = emptyList() }) { Text(t(R.string.security_cancel)) }
            },
        )
    }

    if (moveState.visible) {
        MoveToFolderDialog(
            state = moveState,
            onUp = viewModel::moveUp,
            onEnter = viewModel::browseMoveTo,
            onConfirm = viewModel::confirmMove,
            onDismiss = viewModel::cancelMove,
        )
    }

    if (showCreateDialog) {
        AlertDialog(
            onDismissRequest = { showCreateDialog = false },
            title = { Text(t(R.string.browse_new_folder)) },
            text = {
                Column {
                    OutlinedTextField(
                        value = newFolderName,
                        onValueChange = { newFolderName = it },
                        label = { Text(t(R.string.browse_folder_name)) },
                        singleLine = true,
                        shape = MaterialTheme.shapes.medium,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Spacer(Modifier.height(8.dp))
                    EncryptNameToggle(
                        checked = encryptNewFolderName,
                        onCheckedChange = { encryptNewFolderName = it },
                    )
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    viewModel.createFolder(newFolderName, encryptNewFolderName)
                    newFolderName = ""
                    showCreateDialog = false
                }) { Text(t(R.string.browse_create)) }
            },
            dismissButton = {
                TextButton(onClick = { showCreateDialog = false }) { Text(t(R.string.security_cancel)) }
            },
        )
    }

    if (pendingUpload.isNotEmpty()) {
        val folderLabel = breadcrumbs.lastOrNull()?.second ?: "/"
        val namesReady = pendingUpload.indices.all {
            pendingNames.getOrElse(it) { "" }.isNotBlank()
        }
        val clearPending = {
            pendingUpload = emptyList()
            pendingNames = emptyList()
            pendingIssues = emptyMap()
            pendingTranscode = emptySet()
            probingUpload = false
        }
        AlertDialog(
            onDismissRequest = clearPending,
            title = { Text(t(R.string.browse_upload_files)) },
            text = {
                Column(
                    Modifier
                        .heightIn(max = 320.dp)
                        .verticalScroll(rememberScrollState()),
                ) {
                    Text(t(R.string.browse_upload_file, pendingUpload.size, folderLabel))
                    Spacer(Modifier.height(8.dp))
                    pendingUpload.indices.forEach { index ->
                        OutlinedTextField(
                            value = pendingNames.getOrElse(index) { "" },
                            onValueChange = { value ->
                                pendingNames = pendingNames.toMutableList()
                                    .also { it[index] = value }
                            },
                            modifier = Modifier.fillMaxWidth(),
                            label = {
                                Text(
                                    if (pendingUpload.size == 1) t(R.string.browse_file_name) else t(R.string.browse_file_name2, index + 1),
                                )
                            },
                            singleLine = true,
                        )
                        Spacer(Modifier.height(8.dp))
                    }
                    EncryptNameToggle(
                        checked = encryptUpload,
                        onCheckedChange = { encryptUpload = it },
                        title = t(R.string.browse_encrypt_before_upload),
                        onText = t(R.string.browse_content_filename_both_encrypted_ske_only),
                        offText = t(R.string.browse_uploaded_clear_other_clients_open),
                    )

                    // Only files that will not stream get a switch, and only
                    // when encrypting: a clear upload sends the bytes untouched,
                    // which is the whole point of that toggle.
                    if (encryptUpload && probingUpload) {
                        Spacer(Modifier.height(8.dp))
                        Text(
                            text = t(R.string.encrypt_status_scanning),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    if (encryptUpload && pendingIssues.isNotEmpty()) {
                        Spacer(Modifier.height(8.dp))
                        Text(
                            text = t(
                                R.string.encrypt_stream_issue_summary,
                                pendingIssues.size,
                            ),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        Spacer(Modifier.height(4.dp))
                        pendingIssues.forEach { (uri, verdict) ->
                            val name = pendingNames.getOrElse(
                                pendingUpload.indexOf(uri),
                            ) { uri.lastPathSegment.orEmpty() }
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .padding(vertical = 2.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Column(Modifier.weight(1f)) {
                                    Text(
                                        text = name,
                                        style = MaterialTheme.typography.bodySmall,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        text = streamReasonFor(verdict),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                Switch(
                                    checked = uri in pendingTranscode,
                                    onCheckedChange = { on ->
                                        pendingTranscode = if (on) {
                                            pendingTranscode + uri
                                        } else {
                                            pendingTranscode - uri
                                        }
                                    },
                                )
                            }
                        }
                    }
                }
            },
            confirmButton = {
                TextButton(
                    enabled = namesReady && !probingUpload,
                    onClick = {
                        viewModel.upload(
                            uris = pendingUpload,
                            encrypt = encryptUpload,
                            names = pendingNames,
                            transcode = pendingIssues.filterKeys { it in pendingTranscode },
                        )
                        clearPending()
                    },
                ) { Text(t(R.string.browse_upload)) }
            },
            dismissButton = {
                TextButton(onClick = clearPending) { Text(t(R.string.security_cancel)) }
            },
        )
    }

    if (showOtpDialog) {
        AlertDialog(
            onDismissRequest = { showOtpDialog = false },
            title = { Text(t(R.string.browse_two_step_verification)) },
            text = {
                Column {
                    Text(t(R.string.browse_account_two_step_verification_enter6))
                    Spacer(Modifier.height(12.dp))
                    OutlinedTextField(
                        value = otpCode,
                        onValueChange = { value ->
                            otpCode = value.filter { it.isDigit() }.take(6)
                        },
                        label = { Text(t(R.string.browse_one_time_code)) },
                        singleLine = true,
                        shape = MaterialTheme.shapes.medium,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                TextButton(
                    enabled = otpCode.length >= 6,
                    onClick = {
                        showOtpDialog = false
                        viewModel.connectActive(otpCode)
                    },
                ) { Text(t(R.string.browse_verify_connect)) }
            },
            dismissButton = {
                TextButton(onClick = { showOtpDialog = false }) { Text(t(R.string.security_cancel)) }
            },
        )
    }
}

@Composable
private fun RenameDialog(
    entry: DecryptedEntry,
    onDismiss: () -> Unit,
    onConfirm: (String, Boolean) -> Unit,
) {
    var name by remember(entry.raw.name) {
        mutableStateOf(
            TextFieldValue(
                text = entry.displayName,
                // Pre-select the part worth editing: the stem of a file, and
                // the whole name for a folder. Selecting the extension too
                // meant retyping it correctly every time, which is the kind of
                // small tax that makes people avoid the feature.
                selection = if (entry.isDir) {
                    TextRange(0, entry.displayName.length)
                } else {
                    stemSelection(entry.displayName)
                },
            ),
        )
    }
    // Keep the entry's current form: an encrypted name stays encrypted, a plain
    // one stays plain unless the user opts in.
    var encryptName by remember(entry.raw.name) { mutableStateOf(entry.nameDecrypted) }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(if (entry.isDir) t(R.string.browse_rename_folder) else t(R.string.browse_rename_file)) },
        text = {
            Column {
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it },
                    label = { Text(t(R.string.browse_new_name)) },
                    singleLine = true,
                    shape = MaterialTheme.shapes.medium,
                    modifier = Modifier.fillMaxWidth(),
                )
                Spacer(Modifier.height(8.dp))
                EncryptNameToggle(
                    checked = encryptName,
                    onCheckedChange = { encryptName = it },
                )
            }
        },
        confirmButton = {
            TextButton(
                onClick = { onConfirm(name.text, encryptName) },
                enabled = name.text.isNotBlank() && name.text != entry.displayName,
            ) { Text(t(R.string.browse_rename)) }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(t(R.string.security_cancel)) }
        },
    )
}

/**
 * The selection a rename dialog opens with: the stem of [name].
 *
 * Everything before the last dot is the stem, so "clip.final.mp4" selects
 * "clip.final". Two cases fall back to selecting the whole name: there is no
 * dot, or the dot leads it — ".gitignore" is all extension, and selecting an
 * empty stem would leave the caret at zero with nothing highlighted.
 */
private fun stemSelection(name: String): TextRange {
    val dot = name.lastIndexOf('.')
    return if (dot > 0) TextRange(0, dot) else TextRange(0, name.length)
}

/**
 * Destination picker for a move.
 *
 * It browses the same encrypted tree the list shows, one folder at a time, so
 * the picked path is always one the server already has. The two refusals —
 * "already here" and "into itself" — are decided by the view model and shown
 * instead of a confirm button that would fail.
 */
@Composable
private fun MoveToFolderDialog(
    state: BrowseViewModel.MoveUiState,
    onUp: () -> Unit,
    onEnter: (String) -> Unit,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
) {
    val blockedText = when {
        state.sameFolder -> t(R.string.browse_move_same_folder)
        state.intoItself -> t(R.string.browse_move_into_itself)
        else -> null
    }

    AlertDialog(
        onDismissRequest = { if (!state.isLoading) onDismiss() },
        title = { Text(t(R.string.browse_move_title)) },
        text = {
            Column(modifier = Modifier.fillMaxWidth()) {
                Text(
                    text = t(R.string.browse_move_desc),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Spacer(Modifier.height(10.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    TextButton(onClick = onUp, enabled = !state.isLoading && state.path != "/") {
                        Text(t(R.string.browse_move_up))
                    }
                    Text(
                        text = state.crumbs.joinToString(" / ") { it.second }.ifBlank { "/" },
                        style = MaterialTheme.typography.bodySmall,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                }
                if (state.isLoading) {
                    LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                }
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = 280.dp)
                        .verticalScroll(rememberScrollState()),
                ) {
                    if (!state.isLoading && state.folders.isEmpty()) {
                        Text(
                            text = t(R.string.browse_move_empty),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.padding(vertical = 12.dp),
                        )
                    }
                    state.folders.forEach { folder ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable(enabled = !state.isLoading) {
                                    onEnter("${state.path.trimEnd('/')}/${folder.raw.name}")
                                }
                                .padding(vertical = 10.dp, horizontal = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Folder,
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.primary,
                            )
                            Spacer(Modifier.width(10.dp))
                            Text(
                                text = folder.displayName,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
                blockedText?.let {
                    Spacer(Modifier.height(8.dp))
                    Text(
                        text = it,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.tertiary,
                    )
                }
                state.error?.let {
                    Spacer(Modifier.height(8.dp))
                    Text(
                        text = it,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
            }
        },
        confirmButton = {
            TextButton(
                onClick = onConfirm,
                enabled = !state.blocked && !state.isLoading,
            ) { Text(t(R.string.browse_move_here)) }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !state.isLoading) {
                Text(t(R.string.security_cancel))
            }
        },
    )
}

/**
 * Why the probe flagged a file, in the same words the encrypt screen uses.
 *
 * Shared rather than duplicated: both screens report the same verdict, and a
 * second wording would make one file read like two different problems.
 */
@Composable
private fun streamReasonFor(verdict: Streamability.Verdict): String = when (verdict.reason) {
    Streamability.Reason.CONTAINER ->
        t(R.string.encrypt_reason_container, verdict.container.uppercase())
    Streamability.Reason.VIDEO_CODEC ->
        t(R.string.encrypt_reason_video, verdict.videoCodec)
    Streamability.Reason.AUDIO_CODEC ->
        t(R.string.encrypt_reason_audio, verdict.audioCodec)
    Streamability.Reason.NO_VIDEO ->
        t(R.string.encrypt_reason_no_video)
    Streamability.Reason.FRAGMENTED ->
        t(R.string.encrypt_reason_fragmented)
    Streamability.Reason.KEYFRAMES ->
        t(R.string.encrypt_reason_keyframes)
    Streamability.Reason.UNREADABLE ->
        t(R.string.encrypt_reason_unreadable)
    Streamability.Reason.OK ->
        t(R.string.encrypt_status_ready)
}

/**
 * Optional "encrypt this" checkbox used by the create / rename / upload dialogs.
 *
 * The wording differs per flow — a folder name, a file name, or the whole
 * payload — so the labels are parameters with the name-only text as the default.
 */
@Composable
private fun EncryptNameToggle(
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    title: String = t(R.string.browse_encrypt_names),
    onText: String = t(R.string.browse_saved_cloud_ciphertext_only_app_read),
    offText: String = t(R.string.browse_when_unticked_files_saved_clear_other),
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable { onCheckedChange(!checked) },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Checkbox(checked = checked, onCheckedChange = onCheckedChange)
        Column(modifier = Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyMedium)
            Text(
                text = if (checked) onText else offText,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

@Composable
private fun FileRow(
    entry: DecryptedEntry,
    isSelected: Boolean,
    onClick: () -> Unit,
    onLongClick: () -> Unit,
) {
    val kind = MediaTypes.kindOf(entry.displayName)
    val containerColor = if (isSelected) {
        MaterialTheme.colorScheme.primaryContainer
    } else {
        MaterialTheme.colorScheme.surfaceVariant
    }
    val iconTint = if (isSelected) {
        MaterialTheme.colorScheme.onPrimaryContainer
    } else {
        MaterialTheme.colorScheme.onSurfaceVariant
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .combinedClickable(onClick = onClick, onLongClick = onLongClick)
            .padding(horizontal = 16.dp, vertical = 11.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Surface(
            shape = MaterialTheme.shapes.medium,
            color = containerColor,
            modifier = Modifier.size(46.dp),
        ) {
            Box(contentAlignment = Alignment.Center) {
                Icon(
                    imageVector = iconFor(entry, kind),
                    contentDescription = null,
                    tint = iconTint,
                    modifier = Modifier.size(22.dp),
                )
            }
        }

        Spacer(Modifier.width(14.dp))

        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = entry.displayName,
                style = MaterialTheme.typography.bodyLarge,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Spacer(Modifier.height(2.dp))
            Text(
                text = subtitleFor(entry, kind),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }

        if (isSelected) {
            Icon(
                imageVector = Icons.Rounded.CheckCircle,
                contentDescription = t(R.string.browse_selected),
                tint = MaterialTheme.colorScheme.primary,
                modifier = Modifier.size(22.dp),
            )
        }
    }
}

private fun iconFor(entry: DecryptedEntry, kind: MediaKind): ImageVector = when {
    entry.isDir -> Icons.Rounded.Folder
    kind == MediaKind.VIDEO -> Icons.Rounded.Movie
    kind == MediaKind.AUDIO -> Icons.Rounded.MusicNote
    kind == MediaKind.IMAGE -> Icons.Rounded.Image
    else -> Icons.Rounded.InsertDriveFile
}

private fun subtitleFor(entry: DecryptedEntry, kind: MediaKind): String = when {
    entry.isDir -> t(R.string.browse_folder)
    entry.size > 0 -> "${formatBytes(entry.size)} · ${MediaTypes.labelOf(entry.displayName)}"
    else -> MediaTypes.labelOf(entry.displayName)
}

/** One action of the selection bar, whether it ends up inline or in the menu. */
private data class TopBarAction(
    val icon: ImageVector,
    val label: String,
    val onClick: () -> Unit,
)

/**
 * Fits as many actions on the bar as the screen allows and folds the rest into
 * an overflow menu.
 *
 * The count follows the screen width rather than a fixed number: a phone in
 * portrait only has room for a few 48dp targets next to the title, while a
 * tablet can show them all. Whatever does not fit is still one tap away with its
 * text label, so nothing depends on recognising an icon.
 */
@Composable
private fun AdaptiveActionRow(actions: List<TopBarAction>) {
    val screenWidth = LocalConfiguration.current.screenWidthDp
    // Nav button (56dp) + bar paddings (~32dp) + room for the title (~80dp).
    val slots = ((screenWidth - 168) / 48).coerceIn(2, 6)
    val inline = if (actions.size <= slots) actions else actions.take(slots - 1)
    val overflow = if (actions.size <= slots) emptyList() else actions.drop(slots - 1)

    Row(verticalAlignment = Alignment.CenterVertically) {
        inline.forEach { action ->
            IconButton(onClick = action.onClick) {
                Icon(action.icon, contentDescription = action.label)
            }
        }
        if (overflow.isNotEmpty()) {
            var expanded by remember { mutableStateOf(false) }
            Box {
                IconButton(onClick = { expanded = true }) {
                    Icon(
                        imageVector = Icons.Rounded.MoreVert,
                        contentDescription = t(R.string.components_more),
                    )
                }
                DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
                    overflow.forEach { action ->
                        DropdownMenuItem(
                            text = { Text(action.label) },
                            leadingIcon = { Icon(action.icon, contentDescription = null) },
                            onClick = {
                                expanded = false
                                action.onClick()
                            },
                        )
                    }
                }
            }
        }
    }
}
