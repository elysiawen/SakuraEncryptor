package com.sakura.encryptor.ui.screens.local

import com.sakura.encryptor.R
import com.sakura.encryptor.ui.i18n.t

import android.net.Uri
import android.graphics.Bitmap
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.Dispatchers
import com.sakura.encryptor.core.crypto.SkeCrypto
import com.sakura.encryptor.core.local.CryptoNotifications
import com.sakura.encryptor.core.local.CryptoTaskRunner
import com.sakura.encryptor.core.local.LocalSkeStore
import com.sakura.encryptor.core.local.LocalLibraryRepository
import com.sakura.encryptor.core.media.PreviewLoader
import com.sakura.encryptor.core.session.NameKeyCache
import com.sakura.encryptor.core.session.VaultSession
import com.sakura.encryptor.core.util.DisplayNameOrder
import com.sakura.encryptor.data.prefs.SettingsStore
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/**
 * Local file handling, driven by the **standalone local password** — it is
 * never tied to any cloud profile.
 */
class LocalViewModel(
    private val store: LocalSkeStore,
    private val settings: SettingsStore,
    private val runner: CryptoTaskRunner,
    private val localVault: VaultSession,
    private val notifications: CryptoNotifications,
    private val previews: PreviewLoader,
    private val libraries: LocalLibraryRepository,
) : ViewModel() {

    data class UiState(
        val treeUri: String? = null,
        val entries: List<LocalSkeStore.LocalEntry> = emptyList(),
        val displayNames: Map<String, String> = emptyMap(),
        val isLoading: Boolean = false,
        val busy: Boolean = false,
        val progress: TaskProgress? = null,
        val error: String? = null,
    )

    data class TaskProgress(
        val title: String,
        val fileName: String,
        val index: Int,
        val count: Int,
        val fraction: Float,
    )

    private val _state = MutableStateFlow(UiState())
    val state: StateFlow<UiState> = _state.asStateFlow()

    private val _rememberDefault = MutableStateFlow(false)
    val rememberDefault: StateFlow<Boolean> = _rememberDefault.asStateFlow()

    private val _messages = Channel<String>(Channel.BUFFERED)
    val messages = _messages.receiveAsFlow()

    init {
        localVault.addOnLockListener {
            _state.update {
                it.copy(entries = emptyList(), displayNames = emptyMap(), error = null)
            }
        }

        viewModelScope.launch {
            // The unlock dialog's "remember" default now comes from the active
            // library's own row; there is no global local-password setting.
            _rememberDefault.value = libraries.active()?.remember ?: false

            // The folder can change while this screen is alive — activating a
            // saved local library in the profile screen does exactly that — so
            // the tree uri is followed rather than read once. A cleared uri
            // (the active library was deleted) empties the list instead of
            // leaving the removed folder on screen.
            settings.localTreeUri.collect { stored ->
                val normalized = stored?.takeIf { it.isNotBlank() }
                if (normalized == _state.value.treeUri) return@collect
                if (normalized == null) {
                    _state.update {
                        it.copy(treeUri = null, entries = emptyList(), displayNames = emptyMap(), error = null)
                    }
                } else {
                    _state.update { it.copy(treeUri = normalized) }
                    refresh()
                }
            }
        }

        // Warm the name key in the background so the first scan does not pay the
        // PBKDF2 cost while the user is looking at the screen.
        if (localVault.isUnlocked) {
            viewModelScope.launch(Dispatchers.Default) {
                runCatching { nameKey() }
            }
        }
    }

    /** Unlock the standalone local password, optionally remembering it. */
    suspend fun unlock(password: String, remember: Boolean) {
        localVault.unlock(password)
        // The active library's own row is the only place a password can now be
        // remembered; a folder without a config simply is not remembered.
        libraries.active()?.let { active ->
            libraries.rememberPassword(active.id, password, remember)
        }
        refresh()
    }

    /**
     * The deterministic file-name key for the standalone local password.
     *
     * Looked up in [NameKeyCache], which is keyed by the password itself. A
     * view-model-local cache (the previous approach) kept the key of whichever
     * password was active first, so switching to a second local library — an
     * unlock, not a lock — left the old key in place and decrypted every name
     * to garbage.
     */
    private suspend fun nameKey(): ByteArray = NameKeyCache.get(localVault.requirePassword())

    /** Called once the local vault becomes unlocked, to populate a chosen folder. */
    fun onUnlocked() = refresh()

    fun refresh() {
        val tree = _state.value.treeUri ?: return
        _state.update { it.copy(isLoading = true, error = null) }

        viewModelScope.launch {
            runCatching {
                val entries = store.list(Uri.parse(tree))
                // Without the password we can still list files, just not decrypt
                // their names — the UI falls back to a placeholder for those.
                val names = if (localVault.isUnlocked) {
                    val key = nameKey()
                    entries.associate { entry ->
                        entry.uri.toString() to
                            if (entry.isSke) runner.plainNameOf(entry.name, key) else entry.name
                    }
                } else {
                    emptyMap()
                }
                entries to names
            }.onSuccess { (entries, names) ->
                // SAF hands documents back in arbitrary order and the on-disk
                // names are tokens, so sort by the decrypted name we just
                // resolved (falling back to the raw name while locked).
                val ordered = entries.sortedWith(
                    compareBy(DisplayNameOrder) { names[it.uri.toString()] ?: it.name },
                )
                _state.update {
                    it.copy(entries = ordered, displayNames = names, isLoading = false, error = null)
                }
            }.onFailure { throwable ->
                _state.update {
                    it.copy(isLoading = false, error = throwable.message ?: t(R.string.local_cannot_read_folder))
                }
            }
        }
    }

    /** Decrypt `.ske` documents into the currently browsed directory. */
    fun decrypt(uris: List<Uri>) {
        if (uris.isEmpty()) return
        val tree = _state.value.treeUri
        if (tree == null) {
            emit(t(R.string.local_choose_folder_first))
            return
        }
        if (!localVault.isUnlocked) {
            emit(t(R.string.encrypt_enter_local_password_first))
            return
        }

        startJob(t(R.string.local_decrypting), CryptoNotifications.ID_DECRYPT) { password, onProgress ->
            runner.decrypt(uris, Uri.parse(tree), password, onProgress)
        }
    }

    private fun startJob(
        title: String,
        notificationId: Int,
        block: suspend (String, (CryptoTaskRunner.Progress) -> Unit) -> List<Uri>,
    ) {
        val password = localVault.password
        if (password.isNullOrEmpty()) {
            emit(t(R.string.encrypt_enter_local_password_first))
            return
        }

        _state.update { it.copy(busy = true, progress = null) }

        viewModelScope.launch {
            runCatching {
                block(password) { progress ->
                    _state.update {
                        it.copy(
                            progress = TaskProgress(
                                title = title,
                                fileName = progress.fileName,
                                index = progress.index,
                                count = progress.count,
                                fraction = progress.fraction,
                            )
                        )
                    }
                    notifications.progress(
                        id = notificationId,
                        title = title,
                        text = "${progress.fileName} (${progress.index}/${progress.count})",
                        percent = (progress.fraction * 100).toInt(),
                    )
                }
            }.onSuccess { created ->
                notifications.finished(notificationId, t(R.string.local_complete, title), t(R.string.local_file_processed, created.size))
                _state.update { it.copy(busy = false, progress = null) }
                emit(t(R.string.local_complete_file_processed, title, created.size))
                refresh()
            }.onFailure { throwable ->
                notifications.cancel(notificationId)
                _state.update { it.copy(busy = false, progress = null) }
                emit(throwable.message ?: t(R.string.local_failed, title))
            }
        }
    }

    fun cancelProgressUi() {
        _state.update { it.copy(busy = false, progress = null) }
    }

    fun displayNameOf(entry: LocalSkeStore.LocalEntry): String =
        _state.value.displayNames[entry.uri.toString()] ?: entry.name

    /** Grid preview of [entry]; `null` while locked or when the file has none. */
    suspend fun previewOf(entry: LocalSkeStore.LocalEntry): Bitmap? =
        // A SAF document uri is stable across launches, so it doubles as the
        // cache key (there is nothing else to resolve for local files).
        previews.load(entry.uri.toString(), displayNameOf(entry), localVault.password) { entry.uri }

    private fun emit(text: String) = viewModelScope.launch { _messages.send(text) }
}
