package com.sakura.encryptor.ui.screens.encrypt

import com.sakura.encryptor.R
import com.sakura.encryptor.ui.i18n.t

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.FolderOpen
import androidx.compose.material.icons.rounded.Image
import androidx.compose.material.icons.rounded.InsertDriveFile
import androidx.compose.material.icons.rounded.KeyboardArrowRight
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.UploadFile
import androidx.compose.material.icons.rounded.Visibility
import androidx.compose.material.icons.rounded.VisibilityOff
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.documentfile.provider.DocumentFile
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import com.sakura.encryptor.core.local.DecryptWorkbench
import com.sakura.encryptor.core.session.NameKeyCache
import com.sakura.encryptor.data.prefs.SettingsStore
import com.sakura.encryptor.ui.components.CheckboxRow
import com.sakura.encryptor.ui.components.PrimaryButton
import com.sakura.encryptor.ui.components.SakuraCard
import com.sakura.encryptor.ui.components.SectionHeader
import com.sakura.encryptor.ui.components.SettingRow
import com.sakura.encryptor.ui.components.TaskProgressDialog
import com.sakura.encryptor.ui.rememberAppViewModel
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Decrypt workspace: takes `.ske` containers (picked as files or as a folder)
 * and writes their plaintext into a chosen output folder, optionally pulling
 * out each container's cover picture.
 *
 * Like encryption, picking only *stages* — nothing runs until the user presses
 * the button. The password is typed here rather than read from the local vault,
 * because a container handed over by someone else uses a password the vault has
 * never seen.
 */
class DecryptViewModel(
    private val context: Context,
    private val settings: SettingsStore,
    private val workbench: DecryptWorkbench,
) : ViewModel() {

    /** One container in the queue. */
    data class Item(
        val uri: Uri,
        val rawName: String,
        /** Decrypted display name, or null until a password resolves it. */
        val plainName: String?,
        val rawDirSegments: List<String>,
        val exportCover: Boolean = false,
    )

    /** One pick — a single file, or a folder with every container under it. */
    data class Group(
        val key: String,
        val rawName: String,
        val plainName: String?,
        val isFolder: Boolean,
        val items: List<Item>,
    )

    data class Progress(
        val fileName: String,
        val index: Int,
        val count: Int,
        val fraction: Float,
    )

    data class UiState(
        val outputUri: String? = null,
        val password: String = "",
        val groups: List<Group> = emptyList(),
        val busy: Boolean = false,
        val dialogVisible: Boolean = false,
        val progress: Progress? = null,
        val scanning: Boolean = false,
    ) {
        val containerCount: Int get() = groups.sumOf { it.items.size }
        val coverSelected: Int get() = groups.sumOf { group -> group.items.count { it.exportCover } }
        val canStart: Boolean get() = !busy && !scanning && containerCount > 0
        val runningInBackground: Boolean get() = busy && !dialogVisible
    }

    private val _state = MutableStateFlow(UiState())
    val state: StateFlow<UiState> = _state.asStateFlow()

    private val _messages = Channel<String>(Channel.BUFFERED)
    val messages = _messages.receiveAsFlow()

    private var nameDebounce: Job? = null

    init {
        viewModelScope.launch {
            _state.update { it.copy(outputUri = settings.localDecryptOutputUri.first()) }
        }
    }

    fun onOutputDirSelected(uri: Uri) {
        viewModelScope.launch {
            settings.setLocalDecryptOutputUri(uri.toString())
            _state.update { it.copy(outputUri = uri.toString()) }
        }
    }

    fun onPasswordChange(value: String) {
        _state.update { it.copy(password = value) }
        // Debounced: the name key is a PBKDF2 run, and re-deriving it per
        // keystroke would stutter the field. 400 ms is long enough to settle a
        // burst of typing and short enough to feel immediate.
        nameDebounce?.cancel()
        nameDebounce = viewModelScope.launch {
            delay(400)
            applyNames()
        }
    }

    /** Add picked containers; each becomes its own single-file group. */
    fun addFiles(uris: List<Uri>) {
        if (uris.isEmpty()) return
        viewModelScope.launch {
            _state.update { it.copy(scanning = true) }
            val groups = withContext(Dispatchers.IO) {
                uris.filter { workbench.isContainer(it) }.map { uri ->
                    val name = displayName(uri)
                    Group(
                        key = uri.toString(),
                        rawName = name,
                        plainName = null,
                        isFolder = false,
                        items = listOf(Item(uri = uri, rawName = name, plainName = null, rawDirSegments = emptyList())),
                    )
                }
            }
            _state.update { it.copy(groups = it.groups + groups, scanning = false) }
            applyNames()
        }
    }

    /** Recursively scan a folder for containers and add them as one group. */
    fun addFolder(treeUri: Uri) {
        viewModelScope.launch {
            _state.update { it.copy(scanning = true) }
            val containers = withContext(Dispatchers.IO) { workbench.scanFolder(treeUri) }
            val folderName = withContext(Dispatchers.IO) {
                DocumentFile.fromTreeUri(context, treeUri)?.name
            } ?: treeUri.lastPathSegment.orEmpty()

            val group = Group(
                key = treeUri.toString(),
                rawName = folderName,
                plainName = null,
                isFolder = true,
                items = containers.map {
                    Item(uri = it.uri, rawName = it.rawName, plainName = null, rawDirSegments = it.rawDirSegments)
                },
            )
            _state.update { it.copy(groups = it.groups + group, scanning = false) }
            applyNames()
            if (containers.isEmpty()) emit(t(R.string.decrypt_folder_empty))
        }
    }

    fun removeGroup(key: String) {
        _state.update { it.copy(groups = it.groups.filterNot { group -> group.key == key }) }
    }

    fun clear() {
        if (_state.value.busy) return
        _state.update { it.copy(groups = emptyList()) }
    }

    fun setCover(uri: Uri, export: Boolean) {
        _state.update { state ->
            state.copy(
                groups = state.groups.map { group ->
                    group.copy(
                        items = group.items.map { item ->
                            if (item.uri == uri) item.copy(exportCover = export) else item
                        },
                    )
                },
            )
        }
    }

    fun setAllCovers(groupKey: String, export: Boolean) {
        _state.update { state ->
            state.copy(
                groups = state.groups.map { group ->
                    if (group.key == groupKey) {
                        group.copy(items = group.items.map { it.copy(exportCover = export) })
                    } else {
                        group
                    }
                },
            )
        }
    }

    /** Decrypt every queued container, exporting the ticked covers as it goes. */
    fun start() {
        val snapshot = _state.value
        if (snapshot.busy) return
        val output = snapshot.outputUri
        if (output == null) {
            emit(t(R.string.encrypt_choose_output_folder_first))
            return
        }
        val password = snapshot.password
        if (password.isEmpty()) {
            emit(t(R.string.decrypt_enter_password))
            return
        }
        val items = snapshot.groups.flatMap { it.items }
        if (items.isEmpty()) return

        _state.update { it.copy(busy = true, dialogVisible = true, progress = null) }

        viewModelScope.launch {
            val key = runCatching { NameKeyCache.get(password) }.getOrNull()
            if (key == null) {
                _state.update { it.copy(busy = false, dialogVisible = false) }
                emit(t(R.string.decrypt_failed_password))
                return@launch
            }

            val tree = Uri.parse(output)
            val failed = HashSet<String>()
            var index = 0
            items.forEach { item ->
                index++
                val label = item.plainName ?: item.rawName
                runCatching {
                    val plain = workbench.decryptOne(
                        uri = item.uri,
                        rawName = item.rawName,
                        rawDirSegments = item.rawDirSegments,
                        outputTree = tree,
                        password = password,
                        nameKey = key,
                    ) { done, total ->
                        val fraction = if (total <= 0) 0f else (done.toFloat() / total).coerceIn(0f, 1f)
                        _state.update {
                            it.copy(progress = Progress(label, index, items.size, fraction))
                        }
                    }
                    if (item.exportCover) {
                        workbench.exportCover(
                            uri = item.uri,
                            rawDirSegments = item.rawDirSegments,
                            outputTree = tree,
                            plainName = plain,
                            password = password,
                            nameKey = key,
                        )
                    }
                }.onFailure {
                    failed += item.uri.toString()
                }
            }

            val succeeded = items.size - failed.size
            // Keep only the failures in the queue: the successful ones are done,
            // and leaving them would let a second tap decrypt them again.
            _state.update { current ->
                current.copy(
                    busy = false,
                    dialogVisible = false,
                    progress = null,
                    groups = current.groups.mapNotNull { group ->
                        val remaining = group.items.filter { it.uri.toString() in failed }
                        if (remaining.isEmpty()) null else group.copy(items = remaining)
                    },
                )
            }

            if (failed.isEmpty()) {
                emit(t(R.string.decrypt_complete_file, succeeded))
            } else {
                emit(t(R.string.decrypt_partial, succeeded, failed.size))
            }
        }
    }

    fun dismissProgress() = _state.update { it.copy(dialogVisible = false) }

    fun showProgress() = _state.update { if (it.busy) it.copy(dialogVisible = true) else it }

    /** Resolve the display names for the current password, if any. */
    private suspend fun applyNames() {
        val password = _state.value.password
        if (password.isEmpty()) {
            _state.update { state ->
                state.copy(
                    groups = state.groups.map { group ->
                        group.copy(plainName = null, items = group.items.map { it.copy(plainName = null) })
                    },
                )
            }
            return
        }
        val key = runCatching { NameKeyCache.get(password) }.getOrNull() ?: return
        _state.update { state ->
            state.copy(
                groups = state.groups.map { group ->
                    group.copy(
                        plainName = if (group.isFolder) {
                            workbench.decodeSegment(group.rawName, key)
                        } else {
                            workbench.plainNameOf(group.rawName, key)
                        },
                        items = group.items.map {
                            it.copy(plainName = workbench.plainNameOf(it.rawName, key))
                        },
                    )
                },
            )
        }
    }

    private fun displayName(uri: Uri): String = runCatching {
        context.contentResolver.query(uri, null, null, null, null)?.use { cursor ->
            val index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (index >= 0 && cursor.moveToFirst()) cursor.getString(index) else null
        }
    }.getOrNull()
        ?: DocumentFile.fromSingleUri(context, uri)?.name
        ?: uri.lastPathSegment.orEmpty()

    private fun emit(text: String) = viewModelScope.launch { _messages.send(text) }
}

@Composable
fun DecryptPanel() {
    val context = LocalContext.current
    val viewModel = rememberAppViewModel { c ->
        DecryptViewModel(
            context = context,
            settings = c.settings,
            workbench = DecryptWorkbench(context, c.cipherBlockSourceFactory),
        )
    }

    val state by viewModel.state.collectAsStateWithLifecycle()
    var showPassword by remember { mutableStateOf(false) }
    var coverDialogGroup by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(Unit) {
        viewModel.messages.collect { text ->
            Toast.makeText(context, text, Toast.LENGTH_SHORT).show()
        }
    }

    fun takeFolder(uri: Uri) {
        runCatching {
            context.contentResolver.takePersistableUriPermission(
                uri,
                Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
            )
        }
    }

    val outputPicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        if (uri != null) {
            takeFolder(uri)
            viewModel.onOutputDirSelected(uri)
        }
    }

    val folderPicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        if (uri != null) {
            takeFolder(uri)
            viewModel.addFolder(uri)
        }
    }

    val filePicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.isNotEmpty()) viewModel.addFiles(uris)
    }

    val outputLabel = state.outputUri
        ?.let { Uri.decode(it).substringAfterLast(':').substringAfterLast('/') }
        ?.takeIf { it.isNotBlank() }

    SakuraCard {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(
                imageVector = Icons.Rounded.Lock,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.primary,
                modifier = Modifier.size(22.dp),
            )
            Spacer(Modifier.width(12.dp))
            Column {
                Text(t(R.string.decrypt_workbench_title), style = MaterialTheme.typography.titleMedium)
                Text(
                    text = t(R.string.decrypt_workbench_subtitle),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }

    Spacer(Modifier.height(20.dp))
    SectionHeader(t(R.string.encrypt_output_folder))

    SakuraCard {
        SettingRow(
            title = outputLabel ?: t(R.string.encrypt_choose_output_folder),
            subtitle = t(R.string.decrypt_output_hint),
            onClick = { outputPicker.launch(null) },
            trailing = {
                Icon(
                    imageVector = Icons.Rounded.KeyboardArrowRight,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            },
        )
    }

    Spacer(Modifier.height(20.dp))
    SectionHeader(t(R.string.decrypt_password))

    OutlinedTextField(
        value = state.password,
        onValueChange = viewModel::onPasswordChange,
        label = { Text(t(R.string.decrypt_password)) },
        singleLine = true,
        trailingIcon = {
            IconButton(onClick = { showPassword = !showPassword }) {
                Icon(
                    imageVector = if (showPassword) Icons.Rounded.VisibilityOff else Icons.Rounded.Visibility,
                    contentDescription = if (showPassword) {
                        t(R.string.components_hide_password)
                    } else {
                        t(R.string.components_show_password)
                    },
                    modifier = Modifier.size(19.dp),
                )
            }
        },
        visualTransformation = if (showPassword) {
            VisualTransformation.None
        } else {
            PasswordVisualTransformation()
        },
        keyboardOptions = KeyboardOptions(
            keyboardType = KeyboardType.Password,
            imeAction = ImeAction.Done,
        ),
        shape = MaterialTheme.shapes.medium,
        modifier = Modifier.fillMaxWidth(),
    )

    Spacer(Modifier.height(18.dp))

    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        PrimaryButton(
            text = t(R.string.decrypt_pick_files),
            onClick = { filePicker.launch(arrayOf("*/*")) },
            icon = Icons.Rounded.UploadFile,
            modifier = Modifier.weight(1f),
        )
        PrimaryButton(
            text = t(R.string.decrypt_pick_folder),
            onClick = { folderPicker.launch(null) },
            icon = Icons.Rounded.FolderOpen,
            modifier = Modifier.weight(1f),
        )
    }

    if (state.groups.isNotEmpty()) {
        Spacer(Modifier.height(20.dp))
        DecryptQueue(
            state = state,
            onRemoveGroup = viewModel::removeGroup,
            onCover = viewModel::setCover,
            onChooseCovers = { coverDialogGroup = it },
            onClear = viewModel::clear,
            onStart = viewModel::start,
        )
    }

    if (state.runningInBackground) {
        Spacer(Modifier.height(12.dp))
        SakuraCard {
            SettingRow(
                title = t(R.string.local_decrypting),
                subtitle = state.progress?.let {
                    "${it.fileName}  (${it.index}/${it.count})  ${(it.fraction * 100).toInt()}%"
                } ?: t(R.string.encrypt_preparing),
                onClick = viewModel::showProgress,
                trailing = {
                    Icon(
                        imageVector = Icons.Rounded.KeyboardArrowRight,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                },
            )
        }
    }

    Spacer(Modifier.height(12.dp))
    Row(verticalAlignment = Alignment.CenterVertically) {
        Icon(
            imageVector = Icons.Rounded.InsertDriveFile,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.size(15.dp),
        )
        Spacer(Modifier.width(6.dp))
        Text(
            text = t(R.string.decrypt_only_containers_hint),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }

    Spacer(Modifier.height(40.dp))

    // Only show the dialog while its group still exists. Clearing the key has
    // to happen in an effect, not here: mutating state during composition would
    // schedule another recomposition for a screen that is already drawing.
    val coverGroup = coverDialogGroup?.let { key -> state.groups.firstOrNull { it.key == key } }
    if (coverGroup == null && coverDialogGroup != null) {
        LaunchedEffect(coverDialogGroup) { coverDialogGroup = null }
    }
    if (coverGroup != null) {
        CoverPickerDialog(
            group = coverGroup,
            onSetAll = { on -> viewModel.setAllCovers(coverGroup.key, on) },
            onToggle = { uri, on -> viewModel.setCover(uri, on) },
            onDismiss = { coverDialogGroup = null },
        )
    }

    val progress = state.progress
    if (state.dialogVisible) {
        TaskProgressDialog(
            title = t(R.string.local_decrypting),
            detail = if (progress != null) {
                "${progress.fileName}  (${progress.index}/${progress.count})"
            } else {
                t(R.string.encrypt_preparing)
            },
            fraction = progress?.fraction ?: 0f,
            onSendToBackground = viewModel::dismissProgress,
        )
    }
}

@Composable
private fun DecryptQueue(
    state: DecryptViewModel.UiState,
    onRemoveGroup: (String) -> Unit,
    onCover: (Uri, Boolean) -> Unit,
    onChooseCovers: (String) -> Unit,
    onClear: () -> Unit,
    onStart: () -> Unit,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        SectionHeader(
            text = t(R.string.encrypt_queue_count, state.containerCount),
            modifier = Modifier.weight(1f),
        )
        if (state.scanning) {
            Text(
                text = t(R.string.encrypt_status_scanning),
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Spacer(Modifier.width(8.dp))
        }
        TextButton(onClick = onClear, enabled = !state.busy) {
            Text(t(R.string.encrypt_clear_queue), style = MaterialTheme.typography.labelMedium)
        }
    }

    Spacer(Modifier.height(8.dp))

    state.groups.forEach { group ->
        SakuraCard(modifier = Modifier.padding(bottom = 6.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(
                    imageVector = if (group.isFolder) Icons.Rounded.FolderOpen else Icons.Rounded.InsertDriveFile,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.primary,
                    modifier = Modifier.size(18.dp),
                )
                Spacer(Modifier.width(10.dp))
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = group.plainName ?: group.rawName,
                        style = MaterialTheme.typography.bodyMedium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    // For a file the decrypted name is the title, so the row's
                    // second line carries the original token instead of
                    // repeating it. It is blank while no password has resolved
                    // the name yet (title already shows the token) and for a
                    // folder, which uses a count summary.
                    val subtitle = if (group.isFolder) {
                        t(
                            R.string.decrypt_folder_summary,
                            group.items.size,
                            group.items.count { it.exportCover },
                        )
                    } else {
                        group.rawName.takeIf { group.plainName != null && it != group.plainName }
                    }
                    if (!subtitle.isNullOrBlank()) {
                        Spacer(Modifier.height(2.dp))
                        Text(
                            text = subtitle,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                IconButton(onClick = { onRemoveGroup(group.key) }, enabled = !state.busy) {
                    Icon(
                        imageVector = Icons.Rounded.Close,
                        contentDescription = t(R.string.encrypt_remove_from_queue),
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }

            if (group.isFolder) {
                Spacer(Modifier.height(4.dp))
                TextButton(
                    onClick = { onChooseCovers(group.key) },
                    enabled = !state.busy,
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Image,
                        contentDescription = null,
                        modifier = Modifier.size(15.dp),
                    )
                    Spacer(Modifier.width(6.dp))
                    Text(
                        text = t(
                            R.string.decrypt_choose_covers,
                            group.items.count { it.exportCover },
                            group.items.size,
                        ),
                        style = MaterialTheme.typography.labelMedium,
                    )
                }
            } else {
                val item = group.items.firstOrNull()
                if (item != null) {
                    CheckboxRow(
                        title = t(R.string.decrypt_export_cover),
                        checked = item.exportCover,
                        onCheckedChange = { onCover(item.uri, it) },
                        enabled = !state.busy,
                    )
                }
            }
        }
    }

    Spacer(Modifier.height(10.dp))

    PrimaryButton(
        text = t(R.string.decrypt_start_count, state.containerCount),
        onClick = onStart,
        enabled = state.canStart,
        icon = Icons.Rounded.Lock,
    )
}

@Composable
private fun CoverPickerDialog(
    group: DecryptViewModel.Group,
    onSetAll: (Boolean) -> Unit,
    onToggle: (Uri, Boolean) -> Unit,
    onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(t(R.string.decrypt_cover_dialog_title)) },
        text = {
            Column {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    TextButton(onClick = { onSetAll(true) }) { Text(t(R.string.decrypt_all)) }
                    TextButton(onClick = { onSetAll(false) }) { Text(t(R.string.decrypt_none)) }
                }
                Column(
                    modifier = Modifier
                        .heightIn(max = 360.dp)
                        .verticalScroll(rememberScrollState()),
                ) {
                    group.items.forEach { item ->
                        CheckboxRow(
                            title = item.plainName ?: item.rawName,
                            checked = item.exportCover,
                            onCheckedChange = { on -> onToggle(item.uri, on) },
                        )
                    }
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) { Text(t(R.string.decrypt_done)) }
        },
    )
}
