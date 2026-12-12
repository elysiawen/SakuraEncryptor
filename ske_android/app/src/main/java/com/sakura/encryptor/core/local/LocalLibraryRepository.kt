package com.sakura.encryptor.core.local

import com.sakura.encryptor.R
import com.sakura.encryptor.ui.i18n.t

import com.sakura.encryptor.core.security.KeyStoreManager
import com.sakura.encryptor.core.session.VaultSession
import com.sakura.encryptor.data.db.LocalLibraryDao
import com.sakura.encryptor.data.db.LocalLibraryEntity
import com.sakura.encryptor.data.prefs.SettingsStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first

/**
 * Manages the saved local libraries and the switch between them.
 *
 * A local library pairs a granted SAF folder with its own encryption password,
 * mirroring what a cloud profile does for the remote side. Activating one moves
 * both the folder (through [SettingsStore.localTreeUri], which the browser reads)
 * and the in-memory password, so the rest of the app keeps seeing a single
 * "current local context".
 *
 * Passwords are stored only as Keystore-sealed blobs, and only when the user
 * asked to remember them.
 */
class LocalLibraryRepository(
    private val dao: LocalLibraryDao,
    private val settings: SettingsStore,
    private val keyStore: KeyStoreManager,
    private val localVault: VaultSession,
) {

    fun observeLibraries(): Flow<List<LocalLibraryEntity>> = dao.observeAll()

    val activeId: Flow<Long?> = settings.localActiveId

    suspend fun find(id: Long): LocalLibraryEntity? = dao.find(id)

    suspend fun active(): LocalLibraryEntity? =
        settings.localActiveId.first()?.let { dao.find(it) }

    /**
     * Create or update a library.
     *
     * @param password an empty/null value keeps the stored secret untouched, so
     *   editing the name does not require retyping the password.
     * @return the row id.
     * @throws IllegalStateException when another library already owns the folder.
     */
    suspend fun save(
        id: Long?,
        name: String,
        treeUri: String,
        password: String?,
        remember: Boolean,
    ): Long {
        val existing = id?.let { dao.find(it) }
        val clash = dao.findByTree(treeUri)
        if (clash != null && clash.id != existing?.id) {
            throw IllegalStateException(t(R.string.local_profile_same_folder))
        }

        val typed = password?.takeIf { it.isNotEmpty() }
        val keepSealed = remember && typed == null

        val entity = (existing ?: LocalLibraryEntity(name = name, treeUri = treeUri)).copy(
            name = name.trim().ifBlank { t(R.string.local_profile_unnamed_library) },
            treeUri = treeUri,
            sealedPassword = when {
                typed != null -> if (remember) keyStore.seal(typed) else null
                keepSealed -> existing?.sealedPassword
                else -> null
            },
            remember = remember,
            lastUsedAt = existing?.lastUsedAt ?: System.currentTimeMillis(),
        )

        val newId = dao.upsert(entity)
        return if (newId > 0) newId else entity.id
    }

    /**
     * Make [id] the active library, restoring its stored password when present.
     *
     * @return true when the password could be restored (vault left unlocked).
     */
    suspend fun activateStored(id: Long): Boolean {
        val library = dao.find(id) ?: return false

        // Drop the previous session first. Switching libraries is an unlock,
        // not a lock, so without this the caches that were keyed on the old
        // password (previews, derived keys) would survive the switch and show
        // the wrong data. Doing it before the tree uri is published also means
        // the browsing screen refreshes into the already-unlocked state.
        val password = library.sealedPassword?.let { keyStore.open(it) }
        localVault.lock()
        if (!password.isNullOrEmpty()) {
            localVault.unlock(password)
        }

        settings.setLocalActiveId(id)
        settings.setLocalTreeUri(library.treeUri)
        dao.touch(id, System.currentTimeMillis())

        return !password.isNullOrEmpty()
    }

    /** Unlock the active library with a typed password, optionally remembering it. */
    suspend fun unlockActive(password: String, remember: Boolean) {
        localVault.lock()
        localVault.unlock(password)
        val library = active() ?: return
        dao.upsert(
            library.copy(
                sealedPassword = if (remember) keyStore.seal(password) else null,
                remember = remember,
            )
        )
    }

    /** Remember (or forget) a password for one library without changing the active one. */
    suspend fun rememberPassword(id: Long, password: String, remember: Boolean) {
        val library = dao.find(id) ?: return
        dao.upsert(
            library.copy(
                sealedPassword = if (remember) keyStore.seal(password) else null,
                remember = remember,
            )
        )
    }

    /**
     * Forget a library. Deleting the active one also locks the vault, so no
     * stale password keeps decrypting files from a folder the user just removed.
     */
    suspend fun delete(id: Long) {
        dao.delete(id)
        if (settings.localActiveId.first() == id) {
            settings.setLocalActiveId(null)
            // The folder go with the library: leaving the uri behind would keep
            // the browser pointed at a folder whose config no longer exists.
            settings.setLocalTreeUri(null)
            localVault.lock()
        }
    }
}
