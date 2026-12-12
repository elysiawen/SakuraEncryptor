package com.sakura.encryptor.ui.screens.encrypt

import com.sakura.encryptor.R
import com.sakura.encryptor.ui.i18n.t

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.FolderOpen
import androidx.compose.material.icons.rounded.KeyboardArrowRight
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.Shield
import androidx.compose.material.icons.rounded.UploadFile
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import com.sakura.encryptor.core.crypto.SkeCrypto
import com.sakura.encryptor.core.local.CryptoNotifications
import com.sakura.encryptor.core.local.CryptoTaskRunner
import com.sakura.encryptor.core.local.CryptoTaskService
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.IconButton
import androidx.compose.material3.Switch
import androidx.compose.material3.TextButton
import androidx.compose.ui.text.style.TextOverflow
import com.sakura.encryptor.core.media.ThumbnailGenerator
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import com.sakura.encryptor.core.media.Streamability
import com.sakura.encryptor.core.session.NameKeyCache
import com.sakura.encryptor.core.session.VaultSession
import com.sakura.encryptor.data.prefs.SettingsStore
import com.sakura.encryptor.ui.appContainer
import com.sakura.encryptor.ui.components.LocalUnlockDialog
import com.sakura.encryptor.ui.components.PrimaryButton
import com.sakura.encryptor.ui.components.SakuraCard
import com.sakura.encryptor.ui.components.SakuraTopBar
import com.sakura.encryptor.ui.components.SectionHeader
import com.sakura.encryptor.ui.components.SettingRow
import com.sakura.encryptor.ui.components.TaskProgressDialog
import com.sakura.encryptor.ui.rememberAppViewModel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/**
 * Standalone "encrypt files" workspace, separate from the local file browser.
 *
 * Encryption always targets a dedicated output folder so the result does not
 * get mixed into whatever directory happens to be open elsewhere.
 */
class EncryptViewModel(
    private val settings: SettingsStore,
    private val runner: CryptoTaskRunner,
    private val localVault: VaultSession,
    private val notifications: CryptoNotifications,
    private val context: Context,
) : ViewModel() {

    /**
     * One staged source.
     *
     * The queue is a staging area, not a run: picking files only scans them, and
     * nothing encrypts until the user presses the button. That is what leaves
     * room for the decisions below — a video that will not stream can be
     * re-encoded first, and that choice has to be made before the run, not
     * discovered halfway through it.
     */
    data class Staged(
        val uri: Uri,
        val name: String,
        /** Set once the probe has run. `null` while it is still scanning. */
        val verdict: Streamability.Verdict? = null,
        /** Whether the user asked to re-encode this one. Only meaningful when flagged. */
        val transcode: Boolean = false,
        /** A custom cover picked for this file, as a readable cache path. */
        val coverPath: String? = null,
    ) {
        val scanning: Boolean get() = verdict == null

        /**
         * True when the probe found something wrong that the web player cares
         * about. Unreadable files are not flagged: a probe failure is not
         * evidence of a broken file, and alarming the user over it would be
         * worse than the silence.
         */
        val flagged: Boolean
            get() = verdict?.let { !it.streamable && it.probed && it.reason != Streamability.Reason.UNREADABLE } == true

        /**
         * Whether this row may carry a custom cover.
         *
         * Any video, including one that was flagged and is being re-encoded: the
         * transcode is how such a file gets fixed, and a cover is exactly as
         * meaningful afterwards — it is what the library grid shows, and the
         * grid does not care which container the frames came out of.
         *
         * The old condition excluded flagged files, which meant the videos that
         * most needed a chosen cover — the ones being converted, where the
         * sampled first frame is often the reason the user went looking for the
         * control — were the only ones without it. Not scanning, because the
         * verdict is not known yet and the row is still moving.
         */
        val coverable: Boolean
            get() = canCarryCover(name, scanning)

        companion object {
            /**
             * The rule behind [coverable], as a function of the two things it
             * actually depends on.
             *
             * Split out so it can be checked without a `Uri`: `android.net.Uri`
             * cannot be loaded in a local unit test, so a `Staged` cannot be
             * built there at all. This is the part worth testing — the decision —
             * and it is the part that was wrong.
             */
            fun canCarryCover(name: String, scanning: Boolean): Boolean =
                Streamability.isVideoFile(name) && !scanning
        }
    }

    data class UiState(
        val outputUri: String? = null,
        /**
         * A run is in flight, whether or not its dialog is showing.
         *
         * Distinct from [dialogVisible] because the two answer different
         * questions. "Can the user start another run?" is [busy] and stays true
         * after the dialog is dismissed; "should the dialog be on screen?" is
         * [dialogVisible]. Conflating them meant dismissing the dialog also
         * re-enabled the start button, and the staged queue was still full — so
         * a second tap ran the same files through the cipher again, writing a
         * second set of containers over the first.
         */
        val busy: Boolean = false,
        val dialogVisible: Boolean = false,
        val progress: Progress? = null,
        val staged: List<Staged> = emptyList(),
        val scanning: Boolean = false,
    ) {
        /** Files the probe flagged and the user has not answered for. */
        val undecided: Int get() = staged.count { it.flagged && !it.transcode }

        val flaggedCount: Int get() = staged.count { it.flagged }
        val transcodeCount: Int get() = staged.count { it.flagged && it.transcode }
        val hasIssues: Boolean get() = flaggedCount > 0

        /**
         * Whether pressing start would begin a run.
         *
         * A named property rather than an expression inside the button, because
         * this is the condition the double-encrypt bug lived in: it used to be
         * `!busy`, and `busy` was being cleared by the "run in the background"
         * button. Here it reads the same field the run itself sets, so the two
         * cannot drift.
         *
         * Split into [runInFlight] and [queueReady] so each half can be checked
         * on its own: the bug was entirely in the first half, and a test that
         * has to build a queue to reach it would be testing two things at once.
         */
        val canStart: Boolean
            get() = !runInFlight && queueReady

        /** A run is live, whether or not its dialog is showing. */
        val runInFlight: Boolean
            get() = busy || scanning

        /** There is something to run. */
        val queueReady: Boolean
            get() = staged.isNotEmpty()

        /**
         * Whether a run is live but its dialog is not on screen.
         *
         * Drives the banner that leads back to the progress dialog, and is the
         * only visible sign of a backgrounded run on a device without
         * notification permission.
         */
        val runningInBackground: Boolean
            get() = busy && !dialogVisible
    }

    data class Progress(
        val fileName: String,
        val index: Int,
        val count: Int,
        val fraction: Float,
        val transcoding: Boolean = false,
    )

    private val _state = MutableStateFlow(UiState())
    val state: StateFlow<UiState> = _state.asStateFlow()

    private val _messages = Channel<String>(Channel.BUFFERED)
    val messages = _messages.receiveAsFlow()

    init {
        viewModelScope.launch {
            _state.update { it.copy(outputUri = settings.localOutputUri.first()) }
        }
    }

    fun onOutputDirSelected(uri: Uri) {
        viewModelScope.launch {
            settings.setLocalOutputUri(uri.toString())
            _state.update { it.copy(outputUri = uri.toString()) }
        }
    }

    /**
     * Unlock the local password for this session only.
     *
     * Encryption keys the whole library, so the password is deliberately not
     * sealed to disk: it lives in memory until the vault is locked again.
     */
    suspend fun unlock(password: String) {
        localVault.unlock(password)
    }

    // ── Staging ─────────────────────────────────────────────────

    /**
     * Add sources to the queue and scan them. Nothing encrypts here.
     *
     * No password or output check: picking a file should never be answered with
     * "you have not chosen a folder yet". Both are checked when the run starts,
     * which is the moment they matter.
     */
    /** Add sources while a run is in flight would join a queue the run is not reading. */
    fun stage(uris: List<Uri>) {
        if (uris.isEmpty()) return
        if (_state.value.busy) {
            emit(t(R.string.encrypt_wait_for_current_run))
            return
        }

        val added = uris.map { uri ->
            Staged(uri = uri, name = displayName(uri) ?: uri.lastPathSegment.orEmpty())
        }
        _state.update { it.copy(staged = it.staged + added) }

        viewModelScope.launch {
            _state.update { it.copy(scanning = true) }
            added.forEach { item ->
                val verdict = Streamability.inspect(context, item.uri, item.name)
                _state.update { current ->
                    current.copy(
                        staged = current.staged.map {
                            if (it.uri == item.uri) it.copy(verdict = verdict) else it
                        },
                    )
                }
            }
            _state.update { it.copy(scanning = false) }
        }
    }

    fun removeStaged(uri: Uri) {
        _state.update { current -> current.copy(staged = current.staged.filterNot { it.uri == uri }) }
    }

    fun clearStaged() = _state.update { it.copy(staged = emptyList()) }

    /** Flip one file's answer. Only flagged files have a meaningful switch. */
    fun setTranscode(uri: Uri, transcode: Boolean) {
        _state.update { current ->
            current.copy(
                staged = current.staged.map {
                    if (it.uri == uri && it.flagged) it.copy(transcode = transcode) else it
                },
            )
        }
    }

    fun setTranscodeAll(transcode: Boolean) {
        _state.update { current ->
            current.copy(
                staged = current.staged.map {
                    if (it.flagged) it.copy(transcode = transcode) else it
                },
            )
        }
    }

    /** Give one staged file its own cover image. */
    fun setCover(uri: Uri, coverPath: String?) {
        _state.update { current ->
            current.copy(
                staged = current.staged.map {
                    if (it.uri == uri && it.coverable) it.copy(coverPath = coverPath) else it
                },
            )
        }
    }

    /**
     * Copy a picked cover into the cache and attach it to one file.
     *
     * The copy is not an optimisation: a SAF URI is only readable while the
     * picker's grant is live, and encryption happens long after the dialog is
     * gone. Keeping the URI would produce a container with no cover and no
     * explanation, so the bytes are taken now.
     */
    fun pickCover(uri: Uri, coverUri: Uri) {
        viewModelScope.launch {
            val copied = runCatching {
                withContext(Dispatchers.IO) {
                    val name = displayName(coverUri) ?: "cover.jpg"
                    val extension = name.substringAfterLast('.', "jpg").lowercase()
                        .takeIf { it.isNotEmpty() && it.all(Char::isLetterOrDigit) } ?: "jpg"
                    val target = File(context.cacheDir, "ske_cover_${System.nanoTime()}.$extension")
                    context.contentResolver.openInputStream(coverUri)?.use { input ->
                        target.outputStream().use { out -> input.copyTo(out) }
                    } ?: error("cover unreadable")
                    target
                }
            }.getOrNull()

            if (copied == null) {
                emit(t(R.string.encrypt_cover_unreadable))
                return@launch
            }

            // Reject it here rather than at encryption time: a picture the
            // decoder cannot read would otherwise silently fall back to the
            // automatic frame, and the user would think the picker was broken.
            val usable = withContext(Dispatchers.IO) {
                runCatching { ThumbnailGenerator.fromCover(copied) }.getOrNull() != null
            }
            if (!usable) {
                copied.delete()
                emit(t(R.string.encrypt_cover_unreadable))
                return@launch
            }

            // Drop the previous cover for this row so the cache does not grow
            // one orphan per re-pick.
            _state.value.staged.firstOrNull { it.uri == uri }?.coverPath?.let { old ->
                runCatching { File(old).delete() }
            }
            setCover(uri, copied.absolutePath)
        }
    }

    fun clearCover(uri: Uri) {
        _state.value.staged.firstOrNull { it.uri == uri }?.coverPath?.let { old ->
            runCatching { File(old).delete() }
        }
        setCover(uri, null)
    }

    // ── Running ─────────────────────────────────────────────────

    fun encrypt(uris: List<Uri>, covers: Map<Uri, File> = emptyMap()) {
        if (uris.isEmpty()) return

        // Refuse a second run while one is in flight. The start button is
        // disabled during a run, but the button is not the only way in — the
        // unlock dialog's callback also lands here, and it can fire after the
        // first run has already begun. A guard at the one place runs start is
        // the only version of this that cannot be raced.
        //
        // Checked before anything else is read: a second run would snapshot the
        // same staged list, write the same output names over the first run's
        // containers, and — with a re-encode in the plan — spend the same
        // minutes of encoding twice.
        if (_state.value.busy) return

        val output = _state.value.outputUri
        if (output == null) {
            emit(t(R.string.encrypt_choose_output_folder_first))
            return
        }
        val password = localVault.password
        if (password.isNullOrEmpty()) {
            emit(t(R.string.encrypt_enter_local_password_first))
            return
        }

        // The decisions travel with the run. A source is re-encoded only when
        // the user switched it on *and* the probe produced a verdict to plan
        // from: without one there is no way to know whether the streams can be
        // copied, and copying an unknown codec is how a "transcoded" file ends
        // up still unplayable.
        val transcode = _state.value.staged
            .mapNotNull { item ->
                val verdict = item.verdict
                if (item.transcode && verdict != null) item.uri to verdict else null
            }
            .toMap()

        _state.update { it.copy(busy = true, dialogVisible = true, progress = null) }

        // A long re-encode outlives the interface. Without the service the
        // system may reclaim the process the moment the app is backgrounded,
        // which is exactly when a "run in the background" tap puts it.
        CryptoTaskService.start(
            context = context,
            title = t(R.string.encrypt_encrypting),
            text = t(R.string.encrypt_preparing),
        )

        viewModelScope.launch {
            runCatching {
                runner.encrypt(
                    uris = uris,
                    outputTree = Uri.parse(output),
                    password = password,
                    covers = covers,
                    transcode = transcode,
                    onWarning = { text -> emit(text) },
                ) { progress ->
                    val transcoding = progress.phase == CryptoTaskRunner.Phase.TRANSCODING
                    _state.update {
                        it.copy(
                            progress = Progress(
                                fileName = progress.fileName,
                                index = progress.index,
                                count = progress.count,
                                fraction = progress.fraction,
                                transcoding = transcoding,
                            )
                        )
                    }
                    notifications.progress(
                        id = CryptoNotifications.ID_ENCRYPT,
                        title = if (transcoding) {
                            t(R.string.encrypt_transcoding)
                        } else {
                            t(R.string.encrypt_encrypting)
                        },
                        text = "${progress.fileName} (${progress.index}/${progress.count})",
                        percent = (progress.fraction * 100).toInt(),
                    )
                }
            }.onSuccess { created ->
                CryptoTaskService.stop(context)
                notifications.finished(
                    CryptoNotifications.ID_ENCRYPT,
                    t(R.string.encrypt_encryption_complete),
                    t(R.string.encrypt_file, created.size),
                )
                // The queue is emptied on success only. A failure leaves it in
                // place so the user can retry, but `busy` still drops — a failed
                // run must not lock the screen until the app restarts.
                _state.update {
                    it.copy(
                        busy = false,
                        dialogVisible = false,
                        progress = null,
                        staged = emptyList(),
                    )
                }
                emit(t(R.string.encrypt_encryption_complete_file, created.size))
            }.onFailure { throwable ->
                CryptoTaskService.stop(context)
                notifications.cancel(CryptoNotifications.ID_ENCRYPT)
                _state.update { it.copy(busy = false, dialogVisible = false, progress = null) }
                emit(throwable.message ?: t(R.string.encrypt_encryption_failed))
            }
        }
    }

    /** Encrypt everything staged, in queue order. */
    fun encryptStaged() {
        val snapshot = _state.value.staged
        if (snapshot.isEmpty()) return
        // Covers travel as plain files: the encryption runs on a worker long
        // after the picker's grant has gone.
        val covers = snapshot
            .mapNotNull { item -> item.coverPath?.let { path -> item.uri to File(path) } }
            .toMap()
        encrypt(snapshot.map { it.uri }, covers)
    }

    /**
     * Hide the dialog without touching the run.
     *
     * This is the "run in the background" button, so it must not clear [busy]:
     * the job is still going, the staged queue is still the queue that job is
     * consuming, and starting a second run over it would encrypt every file
     * twice. Only [dialogVisible] changes here — progress keeps arriving into
     * [UiState.progress], and the notification (now backed by a foreground
     * service) is where the user watches it from.
     */
    fun dismissProgress() = _state.update { it.copy(dialogVisible = false) }

    /** Bring the dialog back for a run that was sent to the background. */
    fun showProgress() = _state.update {
        if (it.busy) it.copy(dialogVisible = true) else it
    }

    private fun displayName(uri: Uri): String? = runCatching {
        context.contentResolver.query(uri, null, null, null, null)?.use { cursor ->
            val index = cursor.getColumnIndex(android.provider.OpenableColumns.DISPLAY_NAME)
            if (index >= 0 && cursor.moveToFirst()) cursor.getString(index) else null
        }
    }.getOrNull()

    private fun emit(text: String) = viewModelScope.launch { _messages.send(text) }
}

@Composable
fun EncryptScreen(onOpenDrawer: () -> Unit) {
    val context = LocalContext.current
    val viewModel = rememberAppViewModel { container ->
        EncryptViewModel(
            settings = container.settings,
            runner = container.cryptoTaskRunner,
            localVault = container.localVault,
            notifications = container.cryptoNotifications,
            context = context,
        )
    }

    val state by viewModel.state.collectAsStateWithLifecycle()
    val container = appContainer()
    val unlocked by container.localVault.isUnlockedFlow.collectAsStateWithLifecycle()

    // The dialog is shared by file encryption and the text converter, so it has
    // to carry both the wording and what to resume afterwards. Without that the
    // text actions only opened the prompt and then did nothing once the vault
    // was open — the user had to press the button a second time.
    var unlockRequest by remember { mutableStateOf<UnlockRequest?>(null) }
    var mode by remember { mutableStateOf(EncryptMode.FILES) }
    // Encrypt or decrypt at the top, then files-or-text inside encrypt. Decrypt
    // has no text mode of its own: text decryption lives in the text panel's
    // own "decrypt" button, so a second switch here would only repeat it.
    var workMode by remember { mutableStateOf(WorkMode.ENCRYPT) }

    /**
     * The row whose cover is being picked.
     *
     * The picker is a separate activity, so its result arrives after the click
     * that started it. Without remembering the target the answer would have
     * nowhere to go.
     */
    var coverTarget by remember { mutableStateOf<Uri?>(null) }

    val coverPicker = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocument(),
    ) { picked ->
        val target = coverTarget
        coverTarget = null
        if (picked != null && target != null) viewModel.pickCover(target, picked)
    }

    val outputPicker = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocumentTree(),
    ) { uri ->
        if (uri != null) {
            runCatching {
                context.contentResolver.takePersistableUriPermission(
                    uri,
                    Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
                )
            }
            viewModel.onOutputDirSelected(uri)
        }
    }

    val filePicker = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenMultipleDocuments(),
    ) { uris ->
        // Picking only stages. The password is asked for when the run starts,
        // not here — being stopped for a password before you have chosen the
        // files is the wrong order.
        if (uris.isNotEmpty()) viewModel.stage(uris)
    }

    /**
     * Ask for notification permission, once, when a job goes to the background.
     *
     * A denial is not an error: the job runs either way and the in-app banner
     * still shows its progress. What a denial costs is the notification, so the
     * user is told that much rather than being left to wonder why the shade is
     * empty.
     */
    val notificationPermission = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (!granted) Toast.makeText(
            context,
            t(R.string.encrypt_background_notification_denied),
            Toast.LENGTH_LONG,
        ).show()
    }

    fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        val granted = ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED
        if (!granted) notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
    }

    LaunchedEffect(Unit) {
        viewModel.messages.collect { text ->
            Toast.makeText(context, text, Toast.LENGTH_SHORT).show()
        }
    }

    val outputLabel = state.outputUri
        ?.let { Uri.decode(it).substringAfterLast(':').substringAfterLast('/') }
        ?.takeIf { it.isNotBlank() }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .statusBarsPadding(),
    ) {
        SakuraTopBar(
            title = if (workMode == WorkMode.DECRYPT) {
                t(R.string.encrypt_decrypt)
            } else {
                t(R.string.app_encrypt)
            },
            subtitle = when {
                mode == EncryptMode.TEXT -> t(R.string.encrypt_text_filenames_share_same_encryption)
                workMode == WorkMode.DECRYPT -> t(R.string.decrypt_workbench_subtitle)
                else -> outputLabel?.let { t(R.string.encrypt_output, it) }
                    ?: t(R.string.encrypt_output_folder_chosen)
            },
            onMenu = onOpenDrawer,
        )

        // One primary switch for the direction, then a lighter chip row for the
        // file/text sub-mode. Two equally-wide segmented controls stacked read as
        // two top-level choices and leave the screen with no clear lead.
        SingleChoiceSegmentedButtonRow(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 2.dp),
        ) {
            WorkMode.entries.forEachIndexed { index, item ->
                SegmentedButton(
                    selected = workMode == item,
                    onClick = { workMode = item },
                    shape = SegmentedButtonDefaults.itemShape(
                        index = index,
                        count = WorkMode.entries.size,
                    ),
                ) {
                    Text(item.label)
                }
            }
        }

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            EncryptMode.entries.forEach { item ->
                FilterChip(
                    selected = mode == item,
                    onClick = { mode = item },
                    label = { Text(item.label) },
                )
            }
        }

        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp),
        ) {
            // Decrypt keeps its text mode: the shared converter below handles
            // both directions, so only the file workbench is replaceable here.
            if (workMode == WorkMode.DECRYPT && mode == EncryptMode.FILES) {
                DecryptPanel()
                Spacer(Modifier.height(40.dp))
                return@Column
            }

            // The text workspace has nothing in common with the file one, so it
            // replaces the content outright instead of nesting inside it.
            if (mode == EncryptMode.TEXT) {
                TextConverterPanel(
                    unlocked = unlocked,
                    onRequestUnlock = { encrypting, afterUnlock ->
                        unlockRequest = UnlockRequest(
                            message = if (encrypting) {
                                t(R.string.encrypt_enter_local_password_use_encryption)
                            } else {
                                t(R.string.encrypt_enter_local_password_use_decryption)
                            },
                            confirmLabel = if (encrypting) t(R.string.app_encrypt) else t(R.string.encrypt_decrypt),
                            afterUnlock = afterUnlock,
                        )
                    },
                )
                Spacer(Modifier.height(40.dp))
                return@Column
            }

            SakuraCard {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(
                        imageVector = Icons.Rounded.Shield,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.size(22.dp),
                    )
                    Spacer(Modifier.width(12.dp))
                    Column {
                        Text(t(R.string.encrypt_local_encryption), style = MaterialTheme.typography.titleMedium)
                        Text(
                            text = t(R.string.encrypt_both_content_filename_encrypted_result_uploaded),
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
                    subtitle = t(R.string.encrypt_encrypted_ske_files_saved_here),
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

            Spacer(Modifier.height(22.dp))

            // Two buttons, and picking adds to the queue — there is no separate
            // "add" step, because choosing a file already says what to do with it.
            PrimaryButton(
                text = t(R.string.encrypt_choose_files),
                onClick = { filePicker.launch(arrayOf("*/*")) },
                icon = Icons.Rounded.UploadFile,
            )

            if (state.staged.isNotEmpty()) {
                Spacer(Modifier.height(20.dp))

                // A run that was sent to the background has no dialog and, on a
                // device without notification permission, no notification
                // either. This is the way back to it: the run is still going,
                // the queue is still its own, and the only thing missing is the
                // window onto it.
                if (state.busy && !state.dialogVisible) {
                    SakuraCard {
                        SettingRow(
                            title = if (state.progress?.transcoding == true) {
                                t(R.string.encrypt_transcoding)
                            } else {
                                t(R.string.encrypt_encrypting)
                            },
                            subtitle = state.progress?.let {
                                "${it.fileName}  (${it.index}/${it.count})  " +
                                    "${(it.fraction * 100).toInt()}%"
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
                    Spacer(Modifier.height(12.dp))
                }

                StagedQueue(
                    state = state,
                    onRemove = viewModel::removeStaged,
                    onTranscode = viewModel::setTranscode,
                    onTranscodeAll = viewModel::setTranscodeAll,
                    onClear = viewModel::clearStaged,
                    onPickCover = { target ->
                        // The picker's answer arrives later, so the row it is for
                        // has to be remembered between the two.
                        coverTarget = target
                        coverPicker.launch(arrayOf("image/*"))
                    },
                    onClearCover = viewModel::clearCover,
                    onStart = {
                        if (unlocked) {
                            viewModel.encryptStaged()
                        } else {
                            unlockRequest = UnlockRequest(
                                message = t(R.string.encrypt_enter_local_password_use_encryption),
                                confirmLabel = t(R.string.app_encrypt),
                            ) { viewModel.encryptStaged() }
                        }
                    },
                )
            }

            Spacer(Modifier.height(12.dp))

            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(
                    imageVector = Icons.Rounded.Lock,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(15.dp),
                )
                Spacer(Modifier.width(6.dp))
                Text(
                    text = if (unlocked) {
                        t(R.string.encrypt_local_password_unlocked_ready_encrypt)
                    } else {
                        t(R.string.encrypt_asks_local_password_before_encrypting_remember)
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            if (state.outputUri == null) {
                Spacer(Modifier.height(8.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(
                        imageVector = Icons.Rounded.FolderOpen,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.error,
                        modifier = Modifier.size(15.dp),
                    )
                    Spacer(Modifier.width(6.dp))
                    Text(
                        text = t(R.string.encrypt_choose_output_folder_first),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
            }

            Spacer(Modifier.height(28.dp))
            SectionHeader(t(R.string.encrypt_what_happens_after_encryption))

            SakuraCard {
                BulletLine(t(R.string.encrypt_filenames_become_encrypted_tokens_eg))
                Spacer(Modifier.height(8.dp))
                BulletLine(t(R.string.encrypt_content_split1_mi_b_chunks_encrypted))
                Spacer(Modifier.height(8.dp))
                BulletLine(t(R.string.encrypt_keys_derived_password_via_pbkdf2100))
                Spacer(Modifier.height(8.dp))
                BulletLine(t(R.string.encrypt_original_file_unchanged_deleted))
            }

            Spacer(Modifier.height(40.dp))
        }
    }

    unlockRequest?.let { request ->
        LocalUnlockDialog(
            initialRemember = false,
            showRemember = false,
            message = request.message,
            confirmLabel = request.confirmLabel,
            onDismiss = { unlockRequest = null },
            onSubmit = { password, _ -> viewModel.unlock(password) },
            onUnlocked = {
                unlockRequest = null
                // Finish whatever the user originally pressed.
                request.afterUnlock()
            },
        )
    }

    val progress = state.progress
    if (state.dialogVisible) {
        TaskProgressDialog(
            title = if (progress?.transcoding == true) {
                t(R.string.encrypt_transcoding)
            } else {
                t(R.string.encrypt_encrypting)
            },
            detail = if (progress != null) {
                "${progress.fileName}  (${progress.index}/${progress.count})"
            } else {
                t(R.string.encrypt_preparing)
            },
            fraction = progress?.fraction ?: 0f,
            // Sending a job to the background is the one moment the notification
            // is the only way to see it, so this is where the permission is
            // asked for — not at launch, where a system dialog over an app the
            // user has not touched yet reads as noise.
            onSendToBackground = {
                viewModel.dismissProgress()
                requestNotificationPermission()
            },
        )
    }
}

@Composable
private fun BulletLine(text: String) {
    Row {
        Text(
            text = "·",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.primary,
        )
        Spacer(Modifier.width(8.dp))
        Text(
            text = text,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/** Which workspace the encryption screen is showing. */
private enum class EncryptMode {
    FILES,
    TEXT;

    /** Read on every draw so the segmented control follows the language. */
    val label: String
        get() = when (this) {
            FILES -> t(R.string.player_files)
            TEXT -> t(R.string.encrypt_text)
        }
}

/** Top-level direction: build containers, or get files back out of them. */
private enum class WorkMode {
    ENCRYPT,
    DECRYPT;

    val label: String
        get() = when (this) {
            ENCRYPT -> t(R.string.app_encrypt)
            DECRYPT -> t(R.string.encrypt_decrypt)
        }
}

/**
 * A pending request for the local password.
 *
 * The dialog is shared, so it needs to know which wording to use and, more
 * importantly, what to finish once the vault is open — several different flows
 * sit behind the same prompt.
 */
private class UnlockRequest(
    val message: String,
    val confirmLabel: String,
    val afterUnlock: () -> Unit,
)

/**
 * Turns a snippet of text into the very same kind of token used for file names.
 *
 * Mirrors the desktop GUI's "文本转换" tab: derive the name key from the local
 * password, then apply deterministic AES-GCM. Because it is the same scheme,
 * a token produced here can be pasted back into the CLI or the web client and
 * decrypted there, and vice versa.
 */
@Composable
private fun TextConverterPanel(
    unlocked: Boolean,
    /**
     * Ask for the vault password, then run the supplied continuation so the
     * action the user actually pressed is the one that completes.
     */
    onRequestUnlock: (encrypting: Boolean, afterUnlock: () -> Unit) -> Unit,
) {
    val context = LocalContext.current
    val container = appContainer()
    val scope = rememberCoroutineScope()

    var input by remember { mutableStateOf("") }
    var output by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }

    fun run(encrypting: Boolean) {
        val password = container.localVault.password
        if (password.isNullOrEmpty()) {
            // Not an error: ask for the password, then carry on from here. The
            // recursive call finds a password and takes the normal path.
            onRequestUnlock(encrypting) { run(encrypting) }
            return
        }
        val source = input.trim()
        if (source.isEmpty()) {
            error = t(R.string.encrypt_enter_some_content_first)
            return
        }

        scope.launch {
            runCatching {
                val nameKey = NameKeyCache.get(password)
                if (encrypting) {
                    SkeCrypto.encryptName(source, nameKey)
                } else {
                    SkeCrypto.decryptName(source, nameKey)
                }
            }.onSuccess {
                output = it
                error = null
            }.onFailure {
                output = ""
                error = if (encrypting) {
                    t(R.string.encrypt_encryption_failed)
                } else {
                    t(R.string.encrypt_decryption_failed_wrong_password_text_produced)
                }
            }
        }
    }

    SakuraCard {
        OutlinedTextField(
            value = input,
            onValueChange = { input = it },
            label = { Text(t(R.string.encrypt_enter_content)) },
            placeholder = { Text(t(R.string.encrypt_text_encrypt_paste_ciphertext)) },
            minLines = 4,
            maxLines = 8,
            modifier = Modifier.fillMaxWidth(),
        )

        if (!unlocked) {
            Spacer(Modifier.height(10.dp))
            Text(
                text = t(R.string.encrypt_text_conversion_uses_local_password_asks),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        Spacer(Modifier.height(14.dp))

        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Button(
                onClick = { run(encrypting = true) },
                shape = MaterialTheme.shapes.medium,
            ) {
                Text(t(R.string.app_encrypt))
            }
            OutlinedButton(
                onClick = { run(encrypting = false) },
                shape = MaterialTheme.shapes.medium,
            ) {
                Text(t(R.string.encrypt_decrypt))
            }
        }

        error?.let { message ->
            Spacer(Modifier.height(12.dp))
            Text(
                text = message,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.error,
            )
        }

        if (output.isNotEmpty()) {
            Spacer(Modifier.height(18.dp))
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            Spacer(Modifier.height(16.dp))
            Text(
                text = t(R.string.encrypt_result),
                style = MaterialTheme.typography.labelLarge,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Spacer(Modifier.height(8.dp))
            SelectionContainer {
                Text(
                    text = output,
                    style = MaterialTheme.typography.bodyMedium,
                    fontFamily = FontFamily.Monospace,
                )
            }
            Spacer(Modifier.height(14.dp))
            OutlinedButton(
                onClick = {
                    val clipboard =
                        context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                    clipboard?.setPrimaryClip(ClipData.newPlainText("ske-text", output))
                    Toast.makeText(context, t(R.string.encrypt_copied_clipboard), Toast.LENGTH_SHORT).show()
                },
                shape = MaterialTheme.shapes.medium,
            ) {
                Text(t(R.string.encrypt_copy_result))
            }
        }
    }
}

/**
 * The staging queue.
 *
 * One row per file, and the only decision it offers is a switch on the flagged
 * ones: "re-encode this before encrypting?". A switch rather than two buttons
 * because there are exactly two answers and one of them is the default, so the
 * question is "fix this one?" and not a choice between equal options.
 *
 * The switch sits at the end of the row, where a control that belongs to the
 * whole row belongs.
 */
@Composable
private fun StagedQueue(
    state: EncryptViewModel.UiState,
    onRemove: (Uri) -> Unit,
    onTranscode: (Uri, Boolean) -> Unit,
    onTranscodeAll: (Boolean) -> Unit,
    onClear: () -> Unit,
    onPickCover: (Uri) -> Unit,
    onClearCover: (Uri) -> Unit,
    onStart: () -> Unit,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        SectionHeader(
            text = t(R.string.encrypt_queue_count, state.staged.size),
            modifier = Modifier.weight(1f),
        )
        if (state.scanning) {
            CircularProgressIndicator(
                modifier = Modifier.size(14.dp),
                strokeWidth = 2.dp,
            )
            Spacer(Modifier.width(8.dp))
        }
        // Disabled during a run: the run works from a snapshot, so clearing
        // would not stop it — it would only empty the list the user is
        // watching, leaving a progress bar with no queue behind it.
        TextButton(onClick = onClear, enabled = !state.busy) {
            Text(t(R.string.encrypt_clear_queue), style = MaterialTheme.typography.labelMedium)
        }
    }

    if (state.hasIssues) {
        Spacer(Modifier.height(8.dp))
        SakuraCard {
            Text(
                text = t(R.string.encrypt_stream_issue_summary, state.flaggedCount),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Spacer(Modifier.height(8.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(
                    onClick = { onTranscodeAll(true) },
                    shape = MaterialTheme.shapes.small,
                ) {
                    Text(t(R.string.encrypt_transcode_all), style = MaterialTheme.typography.labelMedium)
                }
                OutlinedButton(
                    onClick = { onTranscodeAll(false) },
                    shape = MaterialTheme.shapes.small,
                ) {
                    Text(t(R.string.encrypt_transcode_none), style = MaterialTheme.typography.labelMedium)
                }
            }
        }
    }

    Spacer(Modifier.height(8.dp))

    state.staged.forEach { item ->
        SakuraCard(modifier = Modifier.padding(bottom = 6.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = item.name,
                        style = MaterialTheme.typography.bodyMedium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Spacer(Modifier.height(2.dp))
                    Text(
                        text = when {
                            item.scanning -> t(R.string.encrypt_status_scanning)
                            item.flagged -> streamReason(item.verdict!!)
                            else -> t(R.string.encrypt_status_ready)
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = if (item.flagged) {
                            MaterialTheme.colorScheme.error
                        } else {
                            MaterialTheme.colorScheme.onSurfaceVariant
                        },
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }

                // Only a flagged file has something to decide. The rest get a
                // plain remove button, so the row is never noisy for no reason.
                if (item.flagged) {
                    Switch(
                        checked = item.transcode,
                        onCheckedChange = { onTranscode(item.uri, it) },
                        enabled = !state.busy,
                    )
                } else {
                    IconButton(onClick = { onRemove(item.uri) }, enabled = !state.busy) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = t(R.string.encrypt_remove_from_queue),
                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }

            // A cover belongs to the video, not to the row's decision, so it gets
            // its own line: only videos offer it, and only while staged.
            if (item.coverable) {
                Spacer(Modifier.height(6.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (item.coverPath != null) {
                        Icon(
                            imageVector = Icons.Rounded.Check,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.primary,
                            modifier = Modifier.size(14.dp),
                        )
                        Spacer(Modifier.width(4.dp))
                        Text(
                            text = t(R.string.encrypt_cover_chosen),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.primary,
                        )
                    }
                    Spacer(Modifier.weight(1f))
                    TextButton(onClick = { onPickCover(item.uri) }, enabled = !state.busy) {
                        Text(
                            text = if (item.coverPath != null) {
                                t(R.string.encrypt_cover_change)
                            } else {
                                t(R.string.encrypt_cover_choose)
                            },
                            style = MaterialTheme.typography.labelMedium,
                        )
                    }
                    if (item.coverPath != null) {
                        TextButton(onClick = { onClearCover(item.uri) }, enabled = !state.busy) {
                            Text(
                                text = t(R.string.encrypt_cover_clear),
                                style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }
            }
        }
    }

    Spacer(Modifier.height(10.dp))

    PrimaryButton(
        text = if (state.transcodeCount > 0) {
            t(R.string.encrypt_start_with_transcode, state.transcodeCount)
        } else {
            t(R.string.encrypt_start_encrypting_count, state.staged.size)
        },
        onClick = onStart,
        enabled = state.canStart,
        icon = Icons.Rounded.Lock,
    )
}

/**
 * The localized reason a file was flagged, matching the desktop client's wording.
 *
 * Explicit branches rather than a lookup table: a key behind a variable is a key
 * nobody can check for staleness later.
 */
@Composable
private fun streamReason(verdict: Streamability.Verdict): String = when (verdict.reason) {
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
