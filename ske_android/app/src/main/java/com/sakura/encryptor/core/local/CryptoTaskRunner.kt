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
import com.sakura.encryptor.core.media.ThumbnailGenerator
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

    data class Progress(
        val fileName: String,
        val index: Int,
        val count: Int,
        val bytesDone: Long,
        val bytesTotal: Long,
    ) {
        val fraction: Float
            get() = if (bytesTotal <= 0) 0f else (bytesDone.toFloat() / bytesTotal).coerceIn(0f, 1f)
    }

    /**
     * Encrypt each of [uris] into [outputTree]; returns the created documents.
     *
     * @param covers a cover picture per source, already copied into the cache by
     *   the caller — SAF gives no stable path, so the copy has to happen while
     *   the picker's permission is still live. A source with no entry gets the
     *   automatic frame.
     */
    suspend fun encrypt(
        uris: List<Uri>,
        outputTree: Uri,
        password: String,
        covers: Map<Uri, File> = emptyMap(),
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
                // Every container carries a preview envelope. Generation lives here rather than in
                // SkeFileCipher so the crypto layer stays free of Android
                // framework types (and unit-testable on the JVM).
                //
                // A chosen cover wins over the sampled frame. Falling back on
                // failure matters: a cover the decoder refuses must not cost the
                // user their encryption.
                val preview = covers[uri]
                    ?.let { cover -> runCatching { ThumbnailGenerator.fromCover(cover) }.getOrNull() }
                    ?: runCatching { ThumbnailGenerator.generate(tempPlain, queryMimeType(uri)) }.getOrNull()
                SkeFileCipher.encryptFile(
                    tempPlain,
                    tempEncrypted,
                    password,
                    preview,
                    // Three fields, because each is something a damaged file name
                    // destroys: the name, the media type (readers otherwise infer
                    // it from the name, so a rename makes it unknowable), and the
                    // plaintext size.
                    meta = mapOf(
                        "name" to displayName,
                        "mime" to (queryMimeType(uri) ?: OCTET_STREAM),
                        "size" to tempPlain.length().toString(),
                    ),
                ) { done, total ->
                    onProgress(Progress(displayName, index + 1, uris.size, done, total))
                }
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

    /** Encrypt a single local file into the app cache; used before uploading. */
    suspend fun encryptToCache(uri: Uri, password: String, onProgress: ((Long, Long) -> Unit)? = null): File =
        withContext(Dispatchers.IO) {
            val tempPlain = createTempFor(queryDisplayName(uri))
            val tempEncrypted = createTemp("ske")
            copyUriToFile(uri, tempPlain)
            // Previews must survive uploads too: this is the path that puts a
            // file into the vault, and a container with an empty envelope
            // shows as a generic tile in every other client.
            val preview = runCatching {
                ThumbnailGenerator.generate(tempPlain, queryMimeType(uri))
            }.getOrNull()
            SkeFileCipher.encryptFile(
                tempPlain,
                tempEncrypted,
                password,
                preview,
                // This path puts the file into the vault, so it is exactly where
                // the stored name matters most — and the type and size go with
                // it for the same reason.
                meta = mapOf(
                    "name" to (queryDisplayName(uri) ?: tempPlain.name),
                    "mime" to (queryMimeType(uri) ?: OCTET_STREAM),
                    "size" to tempPlain.length().toString(),
                ),
            ) { done, total ->
                onProgress?.invoke(done, total)
            }
            tempPlain.delete()
            tempEncrypted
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
