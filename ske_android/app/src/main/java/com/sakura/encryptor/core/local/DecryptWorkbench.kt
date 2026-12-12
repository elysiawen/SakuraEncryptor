package com.sakura.encryptor.core.local

import android.content.Context
import android.net.Uri
import androidx.documentfile.provider.DocumentFile
import com.sakura.encryptor.R
import com.sakura.encryptor.core.crypto.SkeCrypto
import com.sakura.encryptor.core.crypto.SkeFileCipher
import com.sakura.encryptor.core.crypto.SkeFormat
import com.sakura.encryptor.core.media.EnvelopeReader
import com.sakura.encryptor.core.media.readRange
import com.sakura.encryptor.core.player.CipherBlockSourceFactory
import com.sakura.encryptor.ui.i18n.t
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException

/**
 * The decrypt half of the workbench: rebuilds the plaintext of `.ske`
 * containers, optionally pulling out their cover picture.
 *
 * Only containers are handled — recognised by the file magic, never by a
 * `.ske` suffix. A container whose name was stripped or mangled is still a
 * container, and a plain file that happens to end in `.ske` is not one; the
 * magic is the only honest test.
 *
 * Directory names inside a picked folder are encrypted tokens too, so a
 * container keeps the *raw* path it came from and the path is decoded at run
 * time, when the password (and therefore the name key) is known.
 */
class DecryptWorkbench(
    private val context: Context,
    private val sources: CipherBlockSourceFactory,
) {

    /** One container to decrypt, with the raw (still-encrypted) path it sits at. */
    data class Container(
        val uri: Uri,
        val rawName: String,
        /** Encrypted directory names from the picked root down to this file. */
        val rawDirSegments: List<String>,
    )

    /** True when [uri] starts with the `.ske` magic. */
    fun isContainer(uri: Uri): Boolean = runCatching {
        context.contentResolver.openInputStream(uri)?.use { input ->
            val head = ByteArray(SkeFormat.MAGIC.size)
            var read = 0
            while (read < head.size) {
                val n = input.read(head, read, head.size - read)
                if (n < 0) break
                read += n
            }
            read == head.size && head.contentEquals(SkeFormat.MAGIC)
        } ?: false
    }.getOrDefault(false)

    /** Walk [treeUri] recursively and return every container found, with its raw path. */
    suspend fun scanFolder(treeUri: Uri): List<Container> = withContext(Dispatchers.IO) {
        val root = runCatching { DocumentFile.fromTreeUri(context, treeUri) }.getOrNull()
            ?: return@withContext emptyList()
        val out = ArrayList<Container>()
        walk(root, emptyList(), out)
        out
    }

    private fun walk(dir: DocumentFile, segments: List<String>, out: MutableList<Container>) {
        // A provider can refuse to enumerate a child; that is not fatal, and the
        // rest of the folder must still be offered.
        val children = runCatching { dir.listFiles() }.getOrNull() ?: return
        for (child in children) {
            val name = child.name ?: continue
            if (child.isDirectory) {
                walk(child, segments + name, out)
            } else if (isContainer(child.uri)) {
                out += Container(child.uri, name, segments)
            }
        }
    }

    /**
     * Decrypt one container into [outputTree] under [rawDirSegments].
     *
     * @return the plaintext file name that was written (without any dedupe
     *   suffix), so a cover can be named after the same base.
     */
    suspend fun decryptOne(
        uri: Uri,
        rawName: String,
        rawDirSegments: List<String>,
        outputTree: Uri,
        password: String,
        nameKey: ByteArray,
        onProgress: (done: Long, total: Long) -> Unit,
    ): String = withContext(Dispatchers.IO) {
        val tempEncrypted = createTemp("ske")
        val tempPlain = createTemp("out")
        try {
            copyTo(uri, tempEncrypted)
            SkeFileCipher.decryptFile(tempEncrypted, tempPlain, password) { done, total ->
                onProgress(done, total)
            }
            val plainName = plainNameOf(rawName, nameKey, tempEncrypted, password)
            val dir = ensureDir(outputTree, rawDirSegments, nameKey)
            writeFile(dir, safeSegment(plainName), IMAGE_MIME_OR_BINARY, tempPlain)
            plainName
        } finally {
            tempEncrypted.delete()
            tempPlain.delete()
        }
    }

    /**
     * Pull the cover JPEG out of a container and write it beside the decrypted
     * file as `<name>.jpg`.
     *
     * @return the written document, or null when the container carries no
     *   preview (a plain file encrypted without one).
     */
    suspend fun exportCover(
        uri: Uri,
        rawDirSegments: List<String>,
        outputTree: Uri,
        plainName: String,
        password: String,
        nameKey: ByteArray,
    ): Uri? = withContext(Dispatchers.IO) {
        val source = runCatching { sources.create(uri).also { it.open() } }.getOrNull()
            ?: return@withContext null
        try {
            if (source.cipherSize <= 0) return@withContext null
            val headLength = minOf(source.cipherSize, SkeFormat.PROBE_SIZE.toLong()).toInt()
            val head = source.readRange(0, headLength)
            val jpeg = EnvelopeReader.read(head, source, password) ?: return@withContext null

            val dir = ensureDir(outputTree, rawDirSegments, nameKey)
            val stem = plainName.substringBeforeLast('.', plainName)
            val target = uniqueName(dir, "$stem.jpg")
            val document = dir.createFile(JPEG_MIME, target)
                ?: throw IOException(t(R.string.local_cannot_write, target))
            context.contentResolver.openOutputStream(document.uri, "wt")?.use { out ->
                out.write(jpeg)
            } ?: throw IOException(t(R.string.local_cannot_write, target))
            document.uri
        } catch (t: Throwable) {
            // A cover is best-effort, but a cancelled run must stay cancelled
            // rather than be mistaken for "this container has no preview".
            if (t is kotlinx.coroutines.CancellationException) throw t
            null
        } finally {
            runCatching { source.close() }
        }
    }

    /** Resolve the plaintext name, preferring the file name then the container meta. */
    fun plainNameOf(
        encryptedName: String,
        nameKey: ByteArray,
        container: File? = null,
        password: String? = null,
    ): String {
        if (encryptedName.endsWith(SkeFormat.SKE_EXT, ignoreCase = true)) {
            val stem = encryptedName.dropLast(SkeFormat.SKE_EXT.length)
            runCatching { SkeCrypto.decryptName(stem, nameKey) }
                .getOrNull()
                ?.takeIf { it.isNotBlank() }
                ?.let { return it }
        }
        if (container != null && password != null) {
            runCatching { SkeFileCipher.readMeta(container, password)["name"] }
                .getOrNull()
                ?.takeIf { it.isNotBlank() }
                // Only the last component: a hostile container could store a
                // path, and honouring it would write outside the tree.
                ?.let { return File(it).name }
        }
        // Keep whatever we have rather than guessing. For a name that was never
        // encrypted (a plain token) that is the raw name itself.
        return if (encryptedName.endsWith(SkeFormat.SKE_EXT, ignoreCase = true)) {
            encryptedName.dropLast(SkeFormat.SKE_EXT.length)
        } else {
            encryptedName
        }
    }

    /** Decode one encrypted segment; unreadable names are kept as-is. */
    fun decodeSegment(raw: String, nameKey: ByteArray): String =
        runCatching { SkeCrypto.decryptName(raw, nameKey) }
            .getOrNull()
            ?.takeIf { it.isNotBlank() }
            ?: raw

    // -----------------------------------------------------------------------
    // SAF helpers
    // -----------------------------------------------------------------------

    private fun createTemp(suffix: String): File =
        File.createTempFile("ske_", ".$suffix", context.cacheDir)

    private fun copyTo(uri: Uri, target: File) {
        val input = context.contentResolver.openInputStream(uri)
            ?: throw IOException(t(R.string.local_cannot_read_selected_file))
        input.use { source ->
            target.outputStream().use { out -> source.copyTo(out, BUFFER_SIZE) }
        }
    }

    /** Create (or reuse) the nested output directory described by [rawDirSegments]. */
    private fun ensureDir(
        outputTree: Uri,
        rawDirSegments: List<String>,
        nameKey: ByteArray,
    ): DocumentFile {
        var current = DocumentFile.fromTreeUri(context, outputTree)
            ?: throw IOException(t(R.string.local_cannot_access_output_folder_choose_again))
        for (raw in rawDirSegments) {
            val segment = safeSegment(decodeSegment(raw, nameKey))
            val existing = current.findFile(segment)?.takeIf { it.isDirectory }
            current = existing
                ?: current.createDirectory(segment)
                ?: throw IOException(t(R.string.local_cannot_create_output_folder, segment))
        }
        return current
    }

    private fun writeFile(dir: DocumentFile, name: String, mime: String, source: File) {
        val target = uniqueName(dir, name)
        val document = dir.createFile(mime, target)
            ?: throw IOException(t(R.string.local_cannot_create_output_folder, target))
        context.contentResolver.openOutputStream(document.uri, "wt")?.use { out ->
            source.inputStream().use { input -> input.copyTo(out, BUFFER_SIZE) }
        } ?: throw IOException(t(R.string.local_cannot_write, target))
    }

    /**
     * Pick a name that does not collide with an existing document, adding a
     * counter before the extension (`clip (1).mp4`) the way desktop clients do.
     */
    private fun uniqueName(dir: DocumentFile, desired: String): String {
        if (dir.findFile(desired) == null) return desired
        val dot = desired.lastIndexOf('.')
        val stem = if (dot > 0) desired.substring(0, dot) else desired
        val ext = if (dot > 0) desired.substring(dot) else ""
        var counter = 1
        while (true) {
            val candidate = "$stem ($counter)$ext"
            if (dir.findFile(candidate) == null) return candidate
            counter++
        }
    }

    companion object {
        private const val BUFFER_SIZE = 128 * 1024
        private const val JPEG_MIME = "image/jpeg"

        /**
         * Media is written as octet-stream: the real type lives inside the
         * container's metadata and the extension already carries it, so forcing
         * a type here would only mislabel what the provider cannot verify.
         */
        private const val IMAGE_MIME_OR_BINARY = "application/octet-stream"

        /**
         * Keep one path segment safe: slashes would escape the output tree, and
         * control characters can be rejected by the provider.
         */
        fun safeSegment(name: String): String {
            val cleaned = name
                .replace('/', '_')
                .replace('\\', '_')
                .replace(Regex("[\\u0000-\\u001F]"), "_")
                .trim()
            return if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") "_" else cleaned
        }
    }
}
