package com.sakura.encryptor.core.local

import com.sakura.encryptor.R
import com.sakura.encryptor.ui.i18n.t

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import androidx.documentfile.provider.DocumentFile
import com.sakura.encryptor.core.crypto.SkeCrypto
import com.sakura.encryptor.core.crypto.SkeFileCipher
import com.sakura.encryptor.core.crypto.SkeFormat
import com.sakura.encryptor.core.media.Streamability
import com.sakura.encryptor.core.media.ThumbnailGenerator
import com.sakura.encryptor.core.media.VideoTranscoder
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException

/**
 * Runs local encrypt / decrypt jobs against SAF documents.
 *
 * `.ske` requires a rewritable header (its integrity tag covers the whole
 * ciphertext), so work always goes through a seekable file in the app cache
 * and is copied to the destination afterwards.
 */
class CryptoTaskRunner(private val context: Context) {

    /** Which half of a job a progress report belongs to. */
    enum class Phase {
        /** Re-encoding the source so the web player can stream it. */
        TRANSCODING,

        /** Writing the container. */
        ENCRYPTING,
    }

    data class Progress(
        val fileName: String,
        val index: Int,
        val count: Int,
        val bytesDone: Long,
        val bytesTotal: Long,
        val phase: Phase = Phase.ENCRYPTING,
        /**
         * Progress of a phase that has no byte count of its own. Set while
         * transcoding, where the encoder reports a fraction rather than bytes.
         */
        val ratio: Float? = null,
    ) {
        val fraction: Float
            get() = ratio?.coerceIn(0f, 1f)
                ?: if (bytesTotal <= 0) 0f else (bytesDone.toFloat() / bytesTotal).coerceIn(0f, 1f)
    }

    private val transcoder by lazy { VideoTranscoder(context) }

    /**
     * Build one container from one already-copied source.
     *
     * Split out so the transcode decision, the metadata and the cleanup can be
     * exercised without SAF: a test can hand it a plain file and read the
     * container back. Everything the caller supplies — the display name, the
     * cover, the verdict — is the same thing the real run supplies, which is
     * what makes the test worth having.
     *
     * @return the encrypted temporary. The caller owns it and must delete it.
     */
    internal suspend fun encryptOne(
        source: File,
        displayName: String,
        password: String,
        dst: File,
        verdict: Streamability.Verdict? = null,
        cover: File? = null,
        sourceMime: String? = null,
        onPhase: (Phase, Float) -> Unit = { _, _ -> },
        onProgress: ((Long, Long) -> Unit)? = null,
        onWarning: (String) -> Unit = {},
    ): File {
        var tempTranscoded: File? = null
        try {
            if (verdict != null) {
                onPhase(Phase.TRANSCODING, 0f)
                tempTranscoded = runCatching {
                    transcoder.transcode(source, verdict) { ratio ->
                        onPhase(Phase.TRANSCODING, ratio)
                    }
                }.getOrElse { failure ->
                    onWarning(
                        t(
                            R.string.encrypt_transcode_failed,
                            displayName,
                            failure.message ?: failure.javaClass.simpleName,
                        ),
                    )
                    null
                }
            }
            val payload = tempTranscoded ?: source
            val payloadMime = if (tempTranscoded != null) transcoder.outputMime else sourceMime

            onPhase(Phase.ENCRYPTING, 0f)

            // A chosen cover wins over the sampled frame. Falling back on
            // failure matters: a cover the decoder refuses must not cost the
            // user their encryption. The frame is sampled from the bytes that
            // are actually encrypted, so a re-encode gets a preview of what the
            // file now looks like.
            val preview = cover
                ?.let { picture -> runCatching { ThumbnailGenerator.fromCover(picture) }.getOrNull() }
                ?: runCatching { ThumbnailGenerator.generate(payload, payloadMime) }.getOrNull()
            SkeFileCipher.encryptFile(
                payload,
                dst,
                password,
                preview,
                // Three fields, because each is something a damaged file name
                // destroys: the name, the media type (readers otherwise infer it
                // from the name, so a rename makes it unknowable), and the
                // plaintext size.
                //
                // The name stays the user's, not the temporary re-encode's:
                // storing `ske_transcode_8123.mp4` would make every transcoded
                // container look like a crash dump. The MIME follows the bytes
                // actually written, so the original extension can stay while the
                // container remains playable.
                meta = mapOf(
                    "name" to displayName,
                    "mime" to (payloadMime ?: OCTET_STREAM),
                    "size" to payload.length().toString(),
                ),
            ) { done, total ->
                onProgress?.invoke(done, total)
            }
            return dst
        } finally {
            // The re-encode is ours to clean up, on every path out.
            tempTranscoded?.delete()
        }
    }

    /**
     * Encrypt each of [uris] into [outputTree]; returns the created documents.
     *
     * @param covers a cover picture per source, already copied into the cache by
     *   the caller — SAF gives no stable path, so the copy has to happen while
     *   the picker's permission is still live. A source with no entry gets the
     *   automatic frame.
     * @param transcode the sources the user asked to re-encode, with the verdict
     *   that justified it. The plan comes from that verdict, so a file that only
     *   needs re-muxing is not re-encoded for an hour.
     * @param onWarning told about a source that could not be re-encoded and was
     *   encrypted as-is. Never fatal: losing the encryption over a re-encode the
     *   device cannot do would be the worse outcome, and it is exactly what the
     *   desktop client does without ffmpeg.
     */
    suspend fun encrypt(
        uris: List<Uri>,
        outputTree: Uri,
        password: String,
        covers: Map<Uri, File> = emptyMap(),
        transcode: Map<Uri, Streamability.Verdict> = emptyMap(),
        onWarning: (String) -> Unit = {},
        onProgress: (Progress) -> Unit,
    ): List<Uri> = withContext(Dispatchers.IO) {
        val nameKey = SkeCrypto.deriveNameKey(password)
        val created = ArrayList<Uri>(uris.size)

        uris.forEachIndexed { index, uri ->
            val displayName = queryDisplayName(uri) ?: "file_${System.currentTimeMillis()}"
            onProgress(Progress(displayName, index + 1, uris.size, 0, 0))

            val tempPlain = createTempFor(displayName)
            val tempEncrypted = createTemp("ske")
            try {
                copyUriToFile(uri, tempPlain)
                // Re-encode before encrypting when the user asked for it. The
                // source copy is left exactly as it came off the picker; the
                // container is built from the re-encode instead.
                encryptOne(
                    source = tempPlain,
                    displayName = displayName,
                    password = password,
                    dst = tempEncrypted,
                    verdict = transcode[uri],
                    cover = covers[uri],
                    sourceMime = queryMimeType(uri),
                    onPhase = { phase, ratio ->
                        onProgress(
                            Progress(
                                displayName, index + 1, uris.size, 0, 0,
                                phase = phase, ratio = ratio,
                            ),
                        )
                    },
                    onProgress = { done, total ->
                        onProgress(Progress(displayName, index + 1, uris.size, done, total))
                    },
                    onWarning = onWarning,
                )
                val outputName = SkeCrypto.encryptName(displayName, nameKey) + SkeFormat.SKE_EXT
                created += writeToTree(outputTree, outputName, OCTET_STREAM, tempEncrypted)
            } finally {
                tempPlain.delete()
                tempEncrypted.delete()
            }
        }
        created
    }

    /** Decrypt each `.ske` in [uris] into [outputTree]; returns the created documents. */
    suspend fun decrypt(
        uris: List<Uri>,
        outputTree: Uri,
        password: String,
        onProgress: (Progress) -> Unit,
    ): List<Uri> = withContext(Dispatchers.IO) {
        val nameKey = SkeCrypto.deriveNameKey(password)
        val created = ArrayList<Uri>(uris.size)

        uris.forEachIndexed { index, uri ->
            val rawName = queryDisplayName(uri) ?: "file_${System.currentTimeMillis()}.ske"
            onProgress(Progress(rawName, index + 1, uris.size, 0, 0))

            val tempEncrypted = createTemp("ske")
            val tempPlain = createTemp("out")
            try {
                copyUriToFile(uri, tempEncrypted)
                SkeFileCipher.decryptFile(tempEncrypted, tempPlain, password) { done, total ->
                    onProgress(Progress(rawName, index + 1, uris.size, done, total))
                }
                val outputName = plainNameOf(rawName, nameKey, tempEncrypted, password)
                created += writeToTree(outputTree, outputName, OCTET_STREAM, tempPlain)
            } finally {
                tempEncrypted.delete()
                tempPlain.delete()
            }
        }
        created
    }

    /**
     * Resolve the original name of a container, preferring the file name.
     *
     * The file name is the copy the user can see and the one that is normally
     * intact, so it is tried first. The metadata block inside the container is
     * the fallback for the damaged cases — a name truncated by a filesystem or
     * rewritten by a storage service — where the name alone gives no answer.
     *
     * [container] is needed for the fallback; without it this behaves exactly
     * like [plainNameOf].
     */
    fun plainNameOf(encryptedName: String, nameKey: ByteArray, container: File? = null, password: String? = null): String {
        if (!encryptedName.endsWith(SkeFormat.SKE_EXT, ignoreCase = true)) return encryptedName
        val withoutExtension = encryptedName.dropLast(SkeFormat.SKE_EXT.length)

        // First choice: the encrypted name, which is what the user sees.
        runCatching { SkeCrypto.decryptName(withoutExtension, nameKey) }
            .getOrNull()
            ?.takeIf { it.isNotBlank() }
            ?.let { return it }

        // The name is unreadable. The copy inside the container is the only one
        // left, and it survives exactly the damage that breaks a file name.
        if (container != null && password != null) {
            runCatching { SkeFileCipher.readMeta(container, password)["name"] }
                .getOrNull()
                ?.takeIf { it.isNotBlank() }
                // Only the last path component: a hostile container could store
                // a path, and honouring it would write outside the tree.
                ?.let { return File(it).name }
        }

        // Neither copy works. Keep the encrypted stem rather than guessing: a
        // file under the wrong name is worse than one that is obviously broken.
        return withoutExtension
    }

    /**
     * Encrypt a single local file into the app cache; used before uploading.
     *
     * @param transcode when set, the source is re-encoded first and the container
     *   is built from the re-encoded bytes. A failure here is not fatal: the
     *   original is encrypted instead, which is what the desktop client does when
     *   ffmpeg is missing.
     * @param onTranscode progress of the re-encode, 0..1. Null when no re-encode
     *   was asked for.
     */
    suspend fun encryptToCache(
        uri: Uri,
        password: String,
        transcode: Streamability.Verdict? = null,
        onTranscode: ((Float) -> Unit)? = null,
        onProgress: ((Long, Long) -> Unit)? = null,
    ): File = withContext(Dispatchers.IO) {
        val tempPlain = createTempFor(queryDisplayName(uri))
        val tempEncrypted = createTemp("ske")
        try {
            copyUriToFile(uri, tempPlain)
            encryptOne(
                source = tempPlain,
                displayName = queryDisplayName(uri) ?: tempPlain.name,
                password = password,
                dst = tempEncrypted,
                verdict = transcode,
                sourceMime = queryMimeType(uri),
                onPhase = { _, ratio -> onTranscode?.invoke(ratio) },
                onProgress = onProgress,
            )
            tempEncrypted
        } finally {
            tempPlain.delete()
        }
    }

    /** Copy a picked document into the app cache; used by uploads that stay in the clear. */
    suspend fun copyToCache(uri: Uri): File = withContext(Dispatchers.IO) {
        val temp = createTemp("upload")
        copyUriToFile(uri, temp)
        temp
    }

    /** Display name of a picked document, or `null` when the provider hides it. */
    fun displayNameOf(uri: Uri): String? = queryDisplayName(uri)

    /** Size reported by the document provider, or 0 when it cannot be read. */
    fun sizeOf(uri: Uri): Long = runCatching {
        context.contentResolver.query(
            uri,
            arrayOf(OpenableColumns.SIZE),
            null,
            null,
            null,
        )?.use { cursor ->
            if (cursor.moveToFirst() && cursor.columnCount > 0) cursor.getLong(0) else 0L
        } ?: 0L
    }.getOrDefault(0L)

    // -----------------------------------------------------------------------
    // Helpers
    // -----------------------------------------------------------------------

    private fun createTemp(suffix: String): File =
        File.createTempFile("ske_", ".$suffix", context.cacheDir)

    /**
     * Temp file for a copied source, reusing the original extension.
     *
     * `ThumbnailGenerator` tells a video from a picture by extension, so a
     * cache file named `*.plain` would sample nothing at all; keeping the
     * source's suffix is what lets video previews be generated. Non-media
     * sources fall back to `plain`, which is byte-identical for the cipher.
     */
    private fun createTempFor(name: String?): File {
        val extension = name?.substringAfterLast('.', "")?.lowercase().orEmpty()
        val usable = extension.isNotEmpty() && extension.all { it.isLetterOrDigit() }
        return createTemp(if (usable) extension else "plain")
    }

    private fun copyUriToFile(uri: Uri, target: File) {
        val input = context.contentResolver.openInputStream(uri)
            ?: throw IOException(t(R.string.local_cannot_read_selected_file))
        input.use { source ->
            target.outputStream().use { out -> source.copyTo(out, BUFFER_SIZE) }
        }
    }

    private fun writeToTree(treeUri: Uri, name: String, mime: String, source: File): Uri {
        val tree = DocumentFile.fromTreeUri(context, treeUri)
            ?: throw IOException(t(R.string.local_cannot_access_output_folder_choose_again))

        val existing = tree.findFile(name)
        val document = existing ?: tree.createFile(mime, name)
        ?: throw IOException(t(R.string.local_cannot_create_output_folder, name))

        context.contentResolver.openOutputStream(document.uri, "wt")?.use { out ->
            source.inputStream().use { input -> input.copyTo(out, BUFFER_SIZE) }
        } ?: throw IOException(t(R.string.local_cannot_write, name))

        return document.uri
    }

    /** MIME type the provider reports for [uri], or `null` when it has none. */
    private fun queryMimeType(uri: Uri): String? =
        runCatching { context.contentResolver.getType(uri) }.getOrNull()

    private fun queryDisplayName(uri: Uri): String? {
        runCatching {
            context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
                ?.use { cursor ->
                    if (cursor.moveToFirst() && cursor.columnCount > 0) return cursor.getString(0)
                }
        }
        return DocumentFile.fromSingleUri(context, uri)?.name
    }

    companion object {
        private const val BUFFER_SIZE = 128 * 1024
        private const val OCTET_STREAM = "application/octet-stream"
    }
}
