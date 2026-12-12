package com.sakura.encryptor

import android.content.Context
import android.util.Log
import com.sakura.encryptor.core.alist.AListApi
import com.sakura.encryptor.core.openlist.OpenListApi
import com.sakura.encryptor.core.remote.RemoteRepository
import com.sakura.encryptor.core.remote.RemoteSession
import com.sakura.encryptor.core.cache.DerivedKeyCache
import com.sakura.encryptor.core.cache.PlaintextBlockCache
import com.sakura.encryptor.core.cache.ThumbnailDiskCache
import com.sakura.encryptor.core.cache.cacheLimitMbToBytes
import com.sakura.encryptor.core.download.DownloadManager
import com.sakura.encryptor.core.local.CryptoNotifications
import com.sakura.encryptor.core.local.CryptoTaskRunner
import com.sakura.encryptor.core.local.LocalSkeStore
import com.sakura.encryptor.core.local.LocalLibraryRepository
import com.sakura.encryptor.core.media.PreviewCache
import com.sakura.encryptor.core.media.PreviewLoader
import com.sakura.encryptor.core.media.ReaderPageCache
import com.sakura.encryptor.core.embedded.EmbeddedServer
import com.sakura.encryptor.core.embedded.EmbeddedServers
import com.sakura.encryptor.core.player.AudioTags
import com.sakura.encryptor.core.player.CipherBlockSourceFactory
import com.sakura.encryptor.core.player.DecryptedBytesReader
import com.sakura.encryptor.core.player.ImageBytesCache
import com.sakura.encryptor.core.player.LyricLine
import com.sakura.encryptor.core.player.QueueUriResolver
import com.sakura.encryptor.core.player.SiblingLyricsLoader
import com.sakura.encryptor.core.player.SkeDataSourceFactory
import com.sakura.encryptor.core.playlist.PlaylistRepository
import com.sakura.encryptor.core.profile.ProfileRepository
import com.sakura.encryptor.core.security.AppLockManager
import com.sakura.encryptor.core.security.KeyStoreManager
import com.sakura.encryptor.core.session.NameKeyCache
import com.sakura.encryptor.core.session.VaultSession
import com.sakura.encryptor.core.subtitle.SubtitleRepository
import com.sakura.encryptor.core.upload.PendingUploads
import com.sakura.encryptor.core.upload.UploadManager
import com.sakura.encryptor.data.db.SakuraDatabase
import com.sakura.encryptor.data.prefs.SettingsStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import okhttp3.OkHttpClient
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

/**
 * Manual dependency container.
 *
 * The graph is shallow, so an annotated DI framework would add ceremony
 * without buying much. Everything is lazy so cold start stays cheap.
 */
class AppContainer(private val appContext: Context) {

    val applicationContext: Context get() = appContext

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    val json: Json = Json {
        ignoreUnknownKeys = true
        explicitNulls = false
        coerceInputValues = true
        isLenient = true
    }

    val okHttpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(20, TimeUnit.SECONDS)
            .readTimeout(90, TimeUnit.SECONDS)
            .writeTimeout(120, TimeUnit.SECONDS)
            .callTimeout(0, TimeUnit.MILLISECONDS)
            .retryOnConnectionFailure(true)
            .followRedirects(true)
            .build()
    }

    // ---- data ---------------------------------------------------------------
    val settings: SettingsStore by lazy { SettingsStore(appContext) }
    val keyStore: KeyStoreManager by lazy { KeyStoreManager() }

    /**
     * Optional password asked for when the app is opened.
     *
     * Kept apart from [vault] and [localVault] on purpose: those unlock data,
     * this one unlocks the app itself.
     */
    val appLockManager: AppLockManager by lazy { AppLockManager(settings, keyStore, scope) }
    val database: SakuraDatabase by lazy { SakuraDatabase.get(appContext) }

    // ---- cloud --------------------------------------------------------------
    // Each backend owns its client but they share one session, because only
    // one account can be signed in at a time. [remoteRepository] is the only
    // entry point the rest of the app uses, so the active provider is decided
    // once (by the signed-in profile) instead of at every call site.
    val aListApi: AListApi by lazy { AListApi(okHttpClient, json) }
    private val openListApi: OpenListApi by lazy { OpenListApi(okHttpClient, json) }
    private val remoteSession: RemoteSession by lazy { RemoteSession() }

    val remoteRepository: RemoteRepository by lazy {
        RemoteRepository(
            session = remoteSession,
            aListApi = aListApi,
            openListApi = openListApi,
        )
    }

    /**
     * Optional OpenList running inside this process, so a user without a
     * remote server still has somewhere to store files. Resolves to a disabled
     * stand-in in builds that did not run `openlist-lib/build.ps1`.
     */
    val embeddedServer: EmbeddedServer by lazy {
        EmbeddedServers.create(
            context = appContext,
            settings = settings,
            keyStore = keyStore,
            api = aListApi,
            session = remoteSession,
            profiles = profileRepository,
        )
    }

    /**
     * Password of the currently active cloud profile.
     * Settled by [ProfileRepository] whenever the user switches profiles.
     */
    val vault: VaultSession by lazy { VaultSession() }

    /**
     * The standalone local password, deliberately independent from every
     * cloud profile so local `.ske` files keep working on their own.
     */
    val localVault: VaultSession by lazy { VaultSession() }

    val profileRepository: ProfileRepository by lazy {
        ProfileRepository(
            dao = database.profileDao(),
            settings = settings,
            keyStore = keyStore,
            cloudVault = vault,
            remoteRepository = remoteRepository,
        )
    }

    // ---- crypto / playback --------------------------------------------------
    val cipherBlockSourceFactory: CipherBlockSourceFactory by lazy {
        CipherBlockSourceFactory(okHttpClient, appContext)
    }

    /** Reads whole files, decrypting `.ske` containers. Used for images and subtitles. */
    val decryptedBytesReader: DecryptedBytesReader by lazy {
        DecryptedBytesReader(cipherBlockSourceFactory)
    }

    /** Grid-tile previews; reads only the thumbnail envelope, never the whole file. */
    val previewLoader: PreviewLoader by lazy {
        PreviewLoader(appContext, cipherBlockSourceFactory, okHttpClient)
    }

    val subtitleRepository: SubtitleRepository by lazy {
        SubtitleRepository(
            context = appContext,
            remoteRepository = remoteRepository,
            localSkeStore = localSkeStore,
            cipherBlockSourceFactory = cipherBlockSourceFactory,
            bytesReader = decryptedBytesReader,
        )
    }

    /** Builds the "play the rest of this folder" queue for every player. */
    val playlistRepository: PlaylistRepository by lazy {
        PlaylistRepository(
            remoteRepository = remoteRepository,
            localSkeStore = localSkeStore,
            cipherBlockSourceFactory = cipherBlockSourceFactory,
        )
    }

    /**
     * Lyrics stored beside a track as a `.lrc` file.
     *
     * Lives here rather than in the player screen so the lookup can reuse the
     * playlist repository's decrypted directory listing — a lyrics file may be
     * encrypted and named with a token, exactly like the audio it belongs to.
     */
    val siblingLyricsLoader: SiblingLyricsLoader by lazy {
        SiblingLyricsLoader(playlistRepository, cipherBlockSourceFactory)
    }

    @Volatile
    var cacheBlocks: Int = SettingsStore.DEFAULT_CACHE_BLOCKS
        private set

    /**
     * Tags and lyrics, keyed by the stable queue locator.
     *
     * The player screen holds its metadata in `remember {}` state, so leaving
     * it destroys everything and coming back re-reads the network. These maps
     * live as long as the process: a track visited once during a session is
     * never fetched again. Cleared together with the derived keys below.
     */
    val trackTags = ConcurrentHashMap<String, AudioTags>()
    val trackLyrics = ConcurrentHashMap<String, List<LyricLine>>()

    val skeDataSourceFactory: SkeDataSourceFactory by lazy {
        SkeDataSourceFactory(
            sourceFactory = cipherBlockSourceFactory,
            // Local documents use the local password, remote files the cloud one.
            passwordProvider = { uri ->
                when (uri.scheme?.lowercase()) {
                    "content", "file", "android.resource" -> localVault.password
                    else -> vault.password
                }
            },
            cacheBlocksProvider = { cacheBlocks },
        )
    }

    /**
     * Turns queue placeholders into playable urls.
     *
     * Shared deliberately: the playback service resolves an entry in order to
     * play it, while the UI needs the same real url to read lyrics and cover
     * art from. One cache means a track is never resolved twice.
     */
    val queueUriResolver: QueueUriResolver by lazy {
        QueueUriResolver(remoteRepository, cipherBlockSourceFactory)
    }

    // ---- local jobs ---------------------------------------------------------
    val cryptoTaskRunner: CryptoTaskRunner by lazy { CryptoTaskRunner(appContext) }
    val cryptoNotifications: CryptoNotifications by lazy { CryptoNotifications(appContext) }
    val localSkeStore: LocalSkeStore by lazy { LocalSkeStore(appContext) }

    /** Saved local folders, each with its own password. */
    val localLibraryRepository: LocalLibraryRepository by lazy {
        LocalLibraryRepository(
            dao = database.localLibraryDao(),
            settings = settings,
            keyStore = keyStore,
            localVault = localVault,
        )
    }

    val downloadManager: DownloadManager by lazy {
        DownloadManager(appContext, database, remoteRepository, vault, okHttpClient)
    }

    /**
     * Uploads the server may still be writing.
     *
     * In `filesDir`, beside the download partials: the system clears `cacheDir`
     * between launches, and a task id is worthless if the file holding it is
     * gone. The payload itself is never stored here — by the time a row is
     * written, AList already has every byte.
     */
    val uploadPending: PendingUploads by lazy {
        PendingUploads(File(appContext.filesDir, "pending_uploads.json")).load()
    }

    /**
     * Queue for encrypting and pushing local files to the cloud.
     *
     * The *job* is in memory on purpose: the picked documents are content URIs
     * whose read grant dies with the activity, so a restored job could only
     * fail. What a restart does resume is the server-side write, which needs no
     * document at all.
     */
    /**
     * Containers kept for a chunked upload, in `filesDir` for the same reason
     * as the rows: a half-sent upload is only resumable while the bytes are
     * still readable after a restart.
     */
    val uploadPayloadDir: File by lazy { File(appContext.filesDir, "ske_uploads") }

    val uploadManager: UploadManager by lazy {
        UploadManager(
            repository = remoteRepository,
            vault = vault,
            runner = cryptoTaskRunner,
            pending = uploadPending,
            payloadDir = uploadPayloadDir,
        )
    }

    init {
        scope.launch {
            settings.cacheBlocks.collect { cacheBlocks = it }
        }

        // Disk caches live in cacheDir and must exist before the first screen
        // asks for a preview. The toggles mirror the user's settings.
        ThumbnailDiskCache.init(appContext)
        PlaintextBlockCache.init(appContext)
        scope.launch { settings.cacheThumbnails.collect { ThumbnailDiskCache.enabled = it } }
        scope.launch { settings.cacheFiles.collect { PlaintextBlockCache.enabled = it } }
        scope.launch { settings.cacheDerivedKeys.collect { DerivedKeyCache.enabled = it } }
        // Budgets come from the user; lowering one trims the directory at once.
        scope.launch {
            settings.cacheThumbnailLimitMb.collect {
                ThumbnailDiskCache.setLimitBytes(cacheLimitMbToBytes(it))
            }
        }
        scope.launch {
            settings.cacheFileLimitMb.collect {
                PlaintextBlockCache.setLimitBytes(cacheLimitMbToBytes(it))
            }
        }

        // Restore the active local library's password, if it asked to be
        // remembered. There is no global local password any more: each library
        // owns its own, and the encrypt workbench never stores one at all.
        scope.launch {
            runCatching {
                val activeLocal = settings.localActiveId.first()
                if (activeLocal != null) {
                    localLibraryRepository.activateStored(activeLocal)
                }
            }
            localVault.markRestoreFinished()
        }

        // The embedded server comes up first: it only talks to loopback, while
        // a cloud login can take a long time on a slow network and must not
        // keep the built-in server from starting.
        scope.launch {
            val embedded = embeddedServer.restore()
            embedded.onFailure { Log.w(TAG, "The built-in server did not start: ${it.message}") }
            val outcome = embedded.getOrNull()
            if (outcome != null && !outcome.started) {
                Log.w(TAG, "The built-in server is not answering after the restore")
            }
            // The cloud profile is restored afterwards. When the built-in server
            // owns the selection it has already been activated and signed in,
            // so restoring the profile on top of it would only drop that
            // session.
            if (outcome?.ownsProfile != true) {
                runCatching {
                    settings.activeProfileId.first()?.let { profileRepository.activateStored(it) }
                }
            }
            vault.markRestoreFinished()
        }

        // A task id only means something on the server that issued it, so the
        // resume waits for a signed-in session — the stored profile above, or a
        // manual login minutes later. Both arrive through the same flow.
        scope.launch {
            remoteRepository.isLoggedInFlow.collect { loggedIn ->
                if (loggedIn) runCatching { uploadManager.restorePending() }
            }
        }

        val invalidate = {
            skeDataSourceFactory.invalidateKeys()
            // Direct urls are token-bearing, so a lock invalidates them too.
            queueUriResolver.invalidate()
            // Listings were decrypted with the key that is about to be dropped.
            playlistRepository.clearListings()
            // Same for anything the tags/lyrics caches were decrypted from.
            trackTags.clear()
            trackLyrics.clear()
            // Do not keep derived name keys around once a password is locked.
            NameKeyCache.clear()
            // Previews are decrypted bitmaps of the vault's contents.
            PreviewCache.clear()
            // Same for the pages the continuous reader has decrypted.
            ReaderPageCache.clear()
            ImageBytesCache.clear()
            // …and the disk caches hold decrypted media: a locked vault must not
            // leave readable plaintext behind.
            ThumbnailDiskCache.clear()
            PlaintextBlockCache.clear()
            DerivedKeyCache.clear()
        }
        vault.addOnLockListener(invalidate)
        localVault.addOnLockListener(invalidate)
    }

    private companion object {
        const val TAG = "AppContainer"
    }
}
