package com.sakura.encryptor.core.embedded

import android.content.Context
import com.sakura.encryptor.R
import com.sakura.encryptor.core.alist.AListApi
import com.sakura.encryptor.core.profile.ProfileRepository
import com.sakura.encryptor.core.remote.RemoteSession
import com.sakura.encryptor.core.security.KeyStoreManager
import com.sakura.encryptor.data.prefs.SettingsStore

/**
 * What the startup restore of the embedded server did.
 *
 * The server and the selected profile are two separate things: the switch says
 * the server runs, while the profile says which backend the app browses.
 * [ownsProfile] tells the caller that the built-in profile is the selected one
 * and already signed in, so the cloud profile must not be restored on top of
 * it.
 */
data class EmbeddedRestore(
    /** The server is up and answering on loopback. */
    val started: Boolean,
    /** The built-in profile is the selected one and its session is signed in. */
    val ownsProfile: Boolean,
)

/**
 * An OpenList server compiled into the package.
 *
 * The implementation only exists in the `openlist` flavor, so a `plain` build
 * resolves [EmbeddedServers.create] to [DisabledEmbeddedServer] and carries no
 * part of the server. Everything above this interface — profiles, the settings
 * toggle, storage screens — stays backend-agnostic.
 */
interface EmbeddedServer {
    /** True when this package actually ships the Go binding. */
    val isBundled: Boolean
    val isSupported: Boolean
    val address: String
    val isRunning: Boolean

    /** Loopback port the server listens on, as configured in settings. */
    val port: Int

    /** Admin account name the server is set up with. */
    val username: String

    /**
     * Current admin password in plain text, or null when it cannot be read.
     *
     * It is only shown in the settings editor, which is why the sealed copy is
     * unsealed here instead of behind an admin API.
     */
    suspend fun readPassword(): String?

    /**
     * Apply a new port / account. Credentials are pushed to the running server;
     * a changed port is written to disk and takes effect on the next start.
     */
    suspend fun updateSettings(port: Int, username: String, password: String): Result<Unit>

    /**
     * Address and admin token of the embedded endpoint.
     *
     * The token is fetched on demand, because the app's own session is only
     * signed in to the embedded server while the built-in profile is selected.
     */
    suspend fun requireSession(): Pair<String, String>

    suspend fun enable(): Result<Unit>

    /**
     * Starts the server on launch when the user left the switch on.
     *
     * It runs regardless of which profile is selected: the switch is about the
     * server, not about the backend the app browses.
     */
    suspend fun restore(): Result<EmbeddedRestore>

    suspend fun disable()

    fun startForegroundService(context: Context)
    fun stopForegroundService(context: Context)
}

/** Stand-in for packages without the embedded server. */
object DisabledEmbeddedServer : EmbeddedServer {
    private val UNSUPPORTED: String
        get() = com.sakura.encryptor.ui.i18n.t(R.string.embedded_package_include_built_server)

    override val isBundled: Boolean = false
    override val isSupported: Boolean = false
    override val address: String = ""
    override val isRunning: Boolean = false
    override val port: Int = SettingsStore.DEFAULT_LOCAL_PORT
    override val username: String = ""

    override suspend fun readPassword(): String? = null

    override suspend fun updateSettings(port: Int, username: String, password: String): Result<Unit> =
        Result.failure(IllegalStateException(UNSUPPORTED))

    override suspend fun requireSession(): Pair<String, String> = error(UNSUPPORTED)

    override suspend fun enable(): Result<Unit> = Result.failure(IllegalStateException(UNSUPPORTED))

    override suspend fun restore(): Result<EmbeddedRestore> =
        Result.success(EmbeddedRestore(started = false, ownsProfile = false))

    override suspend fun disable() = Unit

    override fun startForegroundService(context: Context) = Unit

    override fun stopForegroundService(context: Context) = Unit
}

object EmbeddedServers {
    private const val IMPLEMENTATION = "com.sakura.encryptor.embedded.BundledOpenList"

    /**
     * Instantiates the flavor's implementation by name.
     *
     * Reflection keeps [AppContainer] free of any compile-time reference to it,
     * which is what lets the plain build drop the class entirely.
     */
    fun create(
        context: Context,
        settings: SettingsStore,
        keyStore: KeyStoreManager,
        api: AListApi,
        session: RemoteSession,
        profiles: ProfileRepository,
    ): EmbeddedServer = runCatching {
        Class.forName(IMPLEMENTATION)
            .getMethod(
                "create",
                Context::class.java,
                SettingsStore::class.java,
                KeyStoreManager::class.java,
                AListApi::class.java,
                RemoteSession::class.java,
                ProfileRepository::class.java,
            )
            .invoke(null, context, settings, keyStore, api, session, profiles) as EmbeddedServer
    }.getOrDefault(DisabledEmbeddedServer)
}
