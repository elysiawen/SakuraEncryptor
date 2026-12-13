package com.sakura.encryptor.ui.screens.browse

import com.sakura.encryptor.R
import com.sakura.encryptor.ui.i18n.t

import android.content.Context
import android.graphics.Bitmap
import android.net.Uri
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import com.sakura.encryptor.core.alist.DecryptedEntry
import com.sakura.encryptor.core.crypto.SkeCrypto
import com.sakura.encryptor.core.crypto.SkeFormat
import com.sakura.encryptor.core.download.DownloadManager
import com.sakura.encryptor.core.local.CryptoTaskRunner
import com.sakura.encryptor.core.media.PreviewLoader
import com.sakura.encryptor.core.media.Streamability
import com.sakura.encryptor.core.player.CipherBlockSourceFactory
import com.sakura.encryptor.core.player.MediaKind
import com.sakura.encryptor.core.player.MetadataReader
import com.sakura.encryptor.core.player.MediaTypes
import com.sakura.encryptor.core.profile.ProfileRepository
import com.sakura.encryptor.core.remote.RemoteException
import com.sakura.encryptor.core.remote.RemoteRepository
import com.sakura.encryptor.core.session.NameKeyCache
import com.sakura.encryptor.core.session.VaultSession
import com.sakura.encryptor.core.upload.UploadManager
import com.sakura.encryptor.data.db.ProfileEntity
import com.sakura.encryptor.ui.navigation.PlaybackSource
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

class BrowseViewModel(
    private val repository: RemoteRepository,
    private val vault: VaultSession,
    private val downloadManager: DownloadManager,
    private val runner: CryptoTaskRunner,
    private val uploadManager: UploadManager,
    private val profileRepository: ProfileRepository,
    private val cipherBlockSourceFactory: CipherBlockSourceFactory,
    private val previews: PreviewLoader,
    private val context: Context,
) : ViewModel() {

    data class UiState(
        val path: String = "/",
        val entries: List<DecryptedEntry> = emptyList(),
        val isLoading: Boolean = false,
        val isRefreshing: Boolean = false,
        val error: String? = null,
        val selected: Set<String> = emptySet(),
        /** True while a `.ske` entry is being resolved to a playable url. */
        val isPreparing: Boolean = false,
    ) {
        val inSelectionMode: Boolean get() = selected.isNotEmpty()
    }

    /**
     * Destination picker for a move.
     *
     * `path` and `from` are the *encrypted* paths the server uses. The folders
     * are the same [DecryptedEntry] rows the browser shows, so tapping one
     * reuses the already-decrypted display name while the stored token is what
     * actually moves.
     */
    data class MoveUiState(
        val visible: Boolean = false,
        val from: String = "/",
        val path: String = "/",
        val crumbs: List<Pair<String, String>> = emptyList(),
        val folders: List<DecryptedEntry> = emptyList(),
        val targets: List<DecryptedEntry> = emptyList(),
        val isLoading: Boolean = false,
        val error: String? = null,
    ) {
        fun entryPath(entry: DecryptedEntry): String =
            "${from.trimEnd('/')}/${entry.raw.name}"

        /** Moving into the folder the entries already live in changes nothing. */
        val sameFolder: Boolean get() = visible && path == from

        /** A folder moved into itself or its own subtree becomes unreachable. */
        val intoItself: Boolean
            get() = visible && targets.any { entry ->
                entry.isDir && (path == entryPath(entry) || path.startsWith("${entryPath(entry)}/"))
            }

        val blocked: Boolean get() = sameFolder || intoItself
    }

    sealed interface Event {
        data class OpenPlayer(
            val uri: String,
            val name: String,
            val source: PlaybackSource,
            /** What the container says it holds, when the name cannot answer. */
            val kind: MediaKind? = null,
            /** Listen to a video instead of watching it, through the music session. */
            val audioOnly: Boolean = false,
        ) : Event
        data class Message(val text: String) : Event

        /** The account asked for a one-time password before it will sign in. */
        data object NeedOtp : Event
    }

    private val _state = MutableStateFlow(UiState())
    val state: StateFlow<UiState> = _state.asStateFlow()

    private val _moveState = MutableStateFlow(MoveUiState())
    val moveState: StateFlow<MoveUiState> = _moveState.asStateFlow()

    private val _events = Channel<Event>(Channel.BUFFERED)
    val events = _events.receiveAsFlow()

    /** Breadcrumb labels derived from the encrypted path. */
    private val _breadcrumbs = MutableStateFlow<List<Pair<String, String>>>(emptyList())
    val breadcrumbs: StateFlow<List<Pair<String, String>>> = _breadcrumbs.asStateFlow()

    private var cachedNameKey: ByteArray? = null

    /** Remote path to already-resolved raw url, so a tile resolves once. */
    private val previewUrls = HashMap<String, String>()

    /**
     * Grid preview of [entry], or `null` for folders and anything the storage
     * cannot preview.
     *
     * A `.ske` container carries the preview in its encrypted envelope: resolving
     * the raw url and reading two small ranges is all it takes. A plain file has
     * no envelope, so it uses the thumbnail AList already put in the listing —
     * one small download instead of the original. Neither path downloads the
     * media itself for a tile.
     */
    suspend fun previewOf(entry: DecryptedEntry): Bitmap? {
        if (entry.isDir) return null
        val remotePath = "${_state.value.path.trimEnd('/')}/${entry.raw.name}"

        if (!entry.isSke) {
            // No storage preview means no tile: pulling a full-size photo (or
            // grabbing a remote frame) for a 320 px square is not worth it.
            val thumb = entry.remoteThumb ?: return null
            return previews.load(
                identity = remotePath,
                displayName = entry.displayName,
                password = null,
                remoteThumbUrl = thumb,
            ) {
                resolvePreviewUri(remotePath)
            }
        }

        // Keyed on the vault path, not on the signed raw url, so the cache
        // survives a restart; when it hits, resolveRemote is never called.
        return previews.load(remotePath, entry.displayName, vault.password) {
            resolvePreviewUri(remotePath)
        }
    }

    private suspend fun resolvePreviewUri(remotePath: String): Uri? {
        previewUrls[remotePath]?.let { return Uri.parse(it) }

        val resolved = runCatching { repository.resolveRemote(remotePath) }.getOrNull() ?: return null
        cipherBlockSourceFactory.rememberSize(resolved.first, resolved.second)
        previewUrls[remotePath] = resolved.first
        return Uri.parse(resolved.first)
    }

    // ---- cloud profiles ------------------------------------------------------

    val profiles: StateFlow<List<ProfileEntity>> = profileRepository.observeProfiles()
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), emptyList())

    val activeProfileId: StateFlow<Long?> = profileRepository.activeProfileId
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), null)

    /** Whether the active profile has a stored password (pre-ticks "remember me"). */
    val rememberDefault: StateFlow<Boolean> =
        combine(profiles, activeProfileId) { list, id ->
            list.firstOrNull { it.id == id }?.canAutoUnlock ?: false
        }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), false)

    /** Unlock the active profile; optionally store the typed password. */
    suspend fun unlockActive(password: String, remember: Boolean) =
        profileRepository.unlockActive(password, remember)

    /**
     * Reconnect the active profile using its stored credentials.
     *
     * AList and OpenList accounts with two-factor login reject the first attempt
     * and surface a need for the one-time code, which the screen then collects
     * and passes back here.
     */
    fun connectActive(otpCode: String = "") {
        viewModelScope.launch {
            profileRepository.connectActive(otpCode)
                .onFailure { throwable ->
                    val needsOtp = (throwable as? RemoteException)?.needsOtp == true
                    if (needsOtp) {
                        _events.send(Event.NeedOtp)
                    } else {
                        send(Event.Message(throwable.message ?: t(R.string.browse_connection_failed)))
                    }
                }
        }
    }

    init {
        vault.addOnLockListener {
            cachedNameKey = null
            _state.update {
                it.copy(
                    entries = emptyList(),
                    selected = emptySet(),
                    isLoading = false,
                    isRefreshing = false,
                    error = null,
                )
            }
            _breadcrumbs.value = emptyList()
        }

        // Warm the name key in the background so the first folder listing does
        // not pay the PBKDF2 cost while the user is looking at the screen.
        if (vault.isUnlocked) {
            viewModelScope.launch(Dispatchers.Default) {
                runCatching { nameKey() }
            }
        }

        // Uploads run in the app-level queue, so a finished one may land while
        // the screen is open; re-list to make the new file visible.
        viewModelScope.launch {
            uploadManager.completed.collect { refresh() }
        }

        // Initial loading is driven by the UI, which observes unlock/login state.
    }

    /**
     * Reset the listing whenever the unlock / login state changes.
     * Called from the UI so the screen reflects "locked" and "not connected".
     */
    fun syncSession() {
        if (!vault.isUnlocked || !repository.isLoggedIn) {
            _state.update {
                it.copy(
                    entries = emptyList(),
                    selected = emptySet(),
                    isLoading = false,
                    isRefreshing = false,
                    error = null,
                )
            }
            _breadcrumbs.value = emptyList()
            return
        }
        load(_state.value.path.ifBlank { "/" }, initial = true)
    }

    /**
     * The deterministic file-name key for the active password.
     *
     * Derived on a background thread and shared process-wide, so it survives
     * tab switches (which recreate this ViewModel) without repeating the
     * expensive PBKDF2 run.
     */
    private suspend fun nameKey(): ByteArray =
        cachedNameKey ?: NameKeyCache.get(vault.requirePassword()).also { cachedNameKey = it }

    fun load(path: String, refresh: Boolean = false, initial: Boolean = false) {
        // Nothing can be listed without both an unlocked vault and a session.
        if (!vault.isUnlocked || !repository.isLoggedIn) {
            _state.update {
                it.copy(
                    path = path,
                    entries = emptyList(),
                    isLoading = false,
                    isRefreshing = false,
                    error = null,
                    selected = emptySet(),
                )
            }
            return
        }

        _state.update {
            it.copy(
                path = path,
                isLoading = initial || it.entries.isEmpty(),
                isRefreshing = !initial && it.entries.isNotEmpty(),
                error = null,
                selected = emptySet(),
            )
        }

        viewModelScope.launch {
            // Path components decrypt locally, so the breadcrumb (and therefore
            // the screen title) updates without waiting for the listing.
            updateBreadcrumbs(path)

            runCatching { repository.list(path, nameKey(), refresh = refresh) }
                .onSuccess { entries ->
                    _state.update {
                        it.copy(
                            entries = entries,
                            isLoading = false,
                            isRefreshing = false,
                            error = null,
                        )
                    }
                }
                .onFailure { throwable ->
                    _state.update {
                        it.copy(
                            isLoading = false,
                            isRefreshing = false,
                            error = throwable.message ?: t(R.string.browse_failed_load),
                        )
                    }
                }
        }
    }

    private suspend fun updateBreadcrumbs(path: String) {
        _breadcrumbs.value = crumbsFor(path, nameKey())
    }

    /** Root-to-[path] trail with decrypted labels. */
    private fun crumbsFor(path: String, key: ByteArray): List<Pair<String, String>> {
        val segments = path.trim('/').split('/').filter { it.isNotEmpty() }
        var accumulated = ""
        val crumbs = ArrayList<Pair<String, String>>(segments.size + 1)
        crumbs += "/" to t(R.string.browse_root)
        for (segment in segments) {
            accumulated = "$accumulated/$segment"
            val label = runCatching { SkeCrypto.decryptName(segment, key) }.getOrDefault(segment)
            crumbs += accumulated to label
        }
        return crumbs
    }

    fun refresh() = load(_state.value.path, refresh = true)

    /** @return true when navigation was consumed (i.e. we moved one level up). */
    fun goUp(): Boolean {
        val path = _state.value.path
        if (path == "/" || path.isBlank()) return false
        val parent = path.trimEnd('/').substringBeforeLast('/', missingDelimiterValue = "")
        load(parent.ifEmpty { "/" })
        return true
    }

    fun openFolder(entry: DecryptedEntry) {
        val child = "${_state.value.path.trimEnd('/')}/${entry.raw.name}"
        load(child)
    }

    fun toggleSelection(encryptedName: String) {
        _state.update { current ->
            val next = current.selected.toMutableSet()
            if (!next.add(encryptedName)) next.remove(encryptedName)
            current.copy(selected = next)
        }
    }

    fun clearSelection() = _state.update { it.copy(selected = emptySet()) }

    /** Resolve a `.ske` entry to a playable URL and emit a navigation event. */
    fun play(entry: DecryptedEntry) = play(entry, audioOnly = false)

    /**
     * The same file with its picture switched off, handed to the music session:
     * it keeps playing after the browser closes, with a mini player to come back.
     */
    fun playAsAudio(entry: DecryptedEntry) = play(entry, audioOnly = true)

    private fun play(entry: DecryptedEntry, audioOnly: Boolean) {
        if (entry.isDir) {
            openFolder(entry)
            return
        }
        // `kindOf` reads the file name, which is only a guess. A container whose
        // name lost its extension is not "unsupported" — it is a video whose name
        // no longer says so, and the container stores its own type. Ask before
        // refusing; the probe costs one short read.
        val namedKind = MediaTypes.kindOf(entry.displayName)

        _state.update { it.copy(isPreparing = true) }
        viewModelScope.launch {
            val remotePath = "${_state.value.path.trimEnd('/')}/${entry.raw.name}"
            runCatching { repository.resolveRemote(remotePath) }
                .onSuccess { (url, size) ->
                    // Seed the exact size AList reported, so the player and the
                    // image decryptor never have to guess it.
                    cipherBlockSourceFactory.rememberSize(url, size)

                    val kind = if (namedKind != MediaKind.OTHER) {
                        namedKind
                    } else {
                        probeKind(url)
                    }
                    if (kind == MediaKind.OTHER) {
                        _state.update { it.copy(isPreparing = false) }
                        send(Event.Message(t(R.string.browse_playable_media_file, entry.displayName)))
                        return@onSuccess
                    }

                    _state.update { it.copy(isPreparing = false) }
                    _events.send(
                        Event.OpenPlayer(
                            uri = url,
                            name = entry.displayName,
                            source = PlaybackSource.CLOUD,
                            kind = kind,
                            audioOnly = audioOnly,
                        )
                    )
                }
                .onFailure { throwable ->
                    _state.update { it.copy(isPreparing = false) }
                    send(Event.Message(throwable.message ?: t(R.string.browse_cannot_get_playback_url)))
                }
        }
    }

    /**
     * The kind the container reports, falling back to OTHER when it says nothing.
     *
     * A failure is not an error here: an unreadable container should still report
     * "unsupported" rather than leave the user waiting on a probe.
     */
    private suspend fun probeKind(url: String): MediaKind = withContext(Dispatchers.IO) {
        runCatching {
            MetadataReader.kindOf(
                cipherBlockSourceFactory,
                Uri.parse(url),
                vault.password.orEmpty(),
            ) ?: MediaKind.OTHER
        }.getOrDefault(MediaKind.OTHER)
    }

    /**
     * Queue a download job for the selection; `.ske` files are decrypted too.
     *
     * Folders are expanded here rather than rejected: the tree is walked on the
     * remote side, every file becomes its own resumable task, and each keeps the
     * folder path it came from so the decrypted output mirrors the remote
     * structure instead of collapsing into one flat folder.
     */
    fun download(entries: List<DecryptedEntry>) {
        if (entries.isEmpty()) {
            send(Event.Message(t(R.string.browse_select_files_download)))
            return
        }
        viewModelScope.launch {
            val key = runCatching { nameKey() }.getOrNull()
            if (key == null) {
                send(Event.Message(t(R.string.browse_select_files_download)))
                return@launch
            }
            val base = _state.value.path.trimEnd('/')

            // remotePath to displayName-relative-output, paired with the entry
            // that carries the size.
            val files = mutableListOf<Triple<String, String, DecryptedEntry>>()
            for (entry in entries) {
                val remotePath = "$base/${entry.raw.name}"
                if (entry.isDir) {
                    collectFolderFiles(remotePath, entry.displayName, key, files)
                } else {
                    files += Triple(remotePath, entry.displayName, entry)
                }
            }

            if (files.isEmpty()) {
                send(Event.Message(t(R.string.browse_select_files_download)))
                return@launch
            }

            send(Event.Message(t(R.string.browse_added_file_download_queue, files.size)))
            for ((remotePath, relativeName, entry) in files) {
                val id = downloadManager.enqueue(entry, remotePath, relativeName)
                downloadManager.start(id)
            }
        }
        clearSelection()
    }

    /**
     * Walk [folderRemotePath] and append every file under it to [out].
     *
     * [relativeName] is the decrypted folder path seen by the user, so the
     * downloaded file keeps readable directory names. A depth cap stops a
     * malformed listing (a folder that lists itself) from looping forever.
     */
    private suspend fun collectFolderFiles(
        folderRemotePath: String,
        relativeName: String,
        key: ByteArray,
        out: MutableList<Triple<String, String, DecryptedEntry>>,
        depth: Int = 0,
    ) {
        if (depth > MAX_FOLDER_DEPTH) return
        val children = runCatching { repository.list(folderRemotePath, key) }.getOrNull() ?: return
        for (child in children) {
            val childRemote = "$folderRemotePath/${child.raw.name}"
            val childRelative = "$relativeName/${child.displayName}"
            if (child.isDir) {
                collectFolderFiles(childRemote, childRelative, key, out, depth + 1)
            } else {
                out += Triple(childRemote, childRelative, child)
            }
        }
    }

    /** Default remote names for [uris], prefilled in the upload dialog. */
    fun suggestedUploadNames(uris: List<Uri>): List<String> =
        uris.map { runner.displayNameOf(it) ?: "file_${System.currentTimeMillis()}" }

    /**
     * Queue the picked local [uris] into the current directory.
     *
     * The actual work lives in the app-level [UploadManager], so it keeps going
     * when this screen is left. With [encrypt] both the bytes and the name are
     * converted into vault format (`.ske`); otherwise the file goes up as-is.
     * [names] holds the user-edited name for each uri; blanks fall back to the
     * picked document's own name.
     *
     * @param transcode the sources to re-encode first, with the verdict the probe
     *   produced. Only meaningful together with [encrypt]: a clear upload sends
     *   the file untouched, and re-encoding it would break that promise.
     */
    fun upload(
        uris: List<Uri>,
        encrypt: Boolean,
        names: List<String> = emptyList(),
        transcode: Map<Uri, Streamability.Verdict> = emptyMap(),
    ) {
        if (uris.isEmpty()) return

        // The form API cannot address a drive root, and a sub-account's
        // virtual root is not a real directory either.
        val target = repository.absolutePath(_state.value.path)
        if (target.isBlank() || target == "/") {
            send(Event.Message(t(R.string.browse_open_specific_folder_before_uploading)))
            return
        }

        val created = runCatching {
            uploadManager.enqueue(
                uris = uris,
                names = names,
                encrypt = encrypt,
                plainPath = _state.value.path,
                transcode = transcode,
            )
        }.getOrElse { throwable ->
            send(Event.Message(throwable.message ?: t(R.string.browse_could_join_upload_queue)))
            return
        }

        send(Event.Message(t(R.string.browse_added_file_upload_queue, created.size)))
    }

    /**
     * Judge a picked set of uploads for streamability.
     *
     * Only videos are probed: the check opens every file with a demuxer, and
     * running it over a folder of documents would cost time to answer a question
     * that does not apply to them. Unreadable files are reported as fine, so a
     * probe failure never blocks an upload.
     */
    fun inspectForUpload(uris: List<Uri>): Map<Uri, Streamability.Verdict> {
        val verdicts = LinkedHashMap<Uri, Streamability.Verdict>()
        for (uri in uris) {
            val name = runner.displayNameOf(uri) ?: continue
            if (!Streamability.isVideoFile(name)) continue
            val verdict = Streamability.inspect(context, uri, name)
            // Only the ones that actually need fixing: the dialog offers to
            // re-encode what will not stream, and listing healthy files would
            // bury that.
            if (!verdict.streamable && verdict.probed && verdict.reason != Streamability.Reason.UNREADABLE) {
                verdicts[uri] = verdict
            }
        }
        return verdicts
    }

    fun delete(entries: List<DecryptedEntry>) {
        val names = entries.map { it.raw.name }
        if (names.isEmpty()) return
        viewModelScope.launch {
            repository.delete(_state.value.path, names)
                .onSuccess {
                    send(Event.Message(t(R.string.browse_item_deleted, names.size)))
                    clearSelection()
                    refresh()
                }
                .onFailure { send(Event.Message(it.message ?: t(R.string.browse_delete_failed))) }
        }
    }

    fun createFolder(plainName: String, encryptName: Boolean) {
        val name = plainName.trim()
        if (name.isEmpty()) return
        viewModelScope.launch {
            repository.makeDirectory(_state.value.path, name, nameKey(), encryptName)
                .onSuccess {
                    send(Event.Message(t(R.string.browse_created, name)))
                    refresh()
                }
                .onFailure { send(Event.Message(it.message ?: t(R.string.browse_failed_create_folder))) }
        }
    }

    /**
     * Rename a file or folder. The user types a plain name; the remote name is
     * re-encoded (the `.ske` suffix is preserved for encrypted files).
     */
    fun rename(entry: DecryptedEntry, newPlainName: String, encryptName: Boolean) {
        val name = newPlainName.trim()
        if (name.isEmpty() || name == entry.displayName) return

        viewModelScope.launch {
            val currentRemoteName = entry.raw.name
            val isSkeFile = currentRemoteName.endsWith(SkeFormat.SKE_EXT, ignoreCase = true)
            // The `.ske` suffix is a type marker, so it survives either way.
            val suffix = if (isSkeFile) SkeFormat.SKE_EXT else ""

            val newRemoteName = if (encryptName) {
                SkeCrypto.encryptName(name, nameKey()) + suffix
            } else {
                name + suffix
            }

            repository.rename(_state.value.path, currentRemoteName, newRemoteName)
                .onSuccess {
                    send(Event.Message(t(R.string.browse_renamed, name)))
                    clearSelection()
                    refresh()
                }
                .onFailure { send(Event.Message(it.message ?: t(R.string.browse_rename_failed))) }
        }
    }

    // ── Move ──

    /** Open the destination picker for [entries], starting in the current folder. */
    fun startMove(entries: List<DecryptedEntry>) {
        if (entries.isEmpty()) return
        val from = _state.value.path
        _moveState.value = MoveUiState(visible = true, from = from, path = from, targets = entries)
        browseMoveTo(from)
    }

    /** Show the folders under [path] in the destination picker. */
    fun browseMoveTo(path: String) {
        val current = _moveState.value
        if (!current.visible) return
        _moveState.update { it.copy(path = path, isLoading = true, error = null) }
        viewModelScope.launch {
            val key = nameKey()
            runCatching { repository.list(path, key) }
                .onSuccess { entries ->
                    _moveState.update {
                        it.copy(
                            path = path,
                            crumbs = crumbsFor(path, key),
                            // The destination is a folder; files have nothing to offer here.
                            folders = entries.filter { entry -> entry.isDir },
                            isLoading = false,
                            error = null,
                        )
                    }
                }
                .onFailure { throwable ->
                    // Keep the picker open: "up" still works, and a retry is one tap.
                    _moveState.update {
                        it.copy(
                            folders = emptyList(),
                            isLoading = false,
                            error = throwable.message ?: t(R.string.browse_failed_load),
                        )
                    }
                }
        }
    }

    fun moveUp() {
        val current = _moveState.value
        if (!current.visible || current.path == "/") return
        val parent = current.path.trimEnd('/').substringBeforeLast('/', missingDelimiterValue = "")
        browseMoveTo(parent.ifEmpty { "/" })
    }

    fun cancelMove() {
        _moveState.value = MoveUiState()
    }

    /** Move the staged entries into the folder the picker is showing. */
    fun confirmMove() {
        val current = _moveState.value
        if (!current.visible || current.blocked || current.targets.isEmpty()) return
        viewModelScope.launch {
            _moveState.update { it.copy(isLoading = true, error = null) }
            repository.move(
                parentPath = current.from,
                encryptedNames = current.targets.map { it.raw.name },
                destinationPath = current.path,
            )
                .onSuccess {
                    // Force the destination's directory cache to re-scan, so the
                    // moved entries are there when the user opens that folder.
                    runCatching { repository.list(current.path, nameKey(), refresh = true) }
                    send(Event.Message(t(R.string.browse_moved, current.targets.size)))
                    _moveState.value = MoveUiState()
                    clearSelection()
                    refresh()
                }
                .onFailure { throwable ->
                    _moveState.update {
                        it.copy(
                            isLoading = false,
                            error = throwable.message ?: t(R.string.browse_move_failed),
                        )
                    }
                }
        }
    }

    private fun send(event: Event) = viewModelScope.launch { _events.send(event) }

    private companion object {
        /** Guard against a listing that points a folder at itself. */
        const val MAX_FOLDER_DEPTH = 32
    }
}
