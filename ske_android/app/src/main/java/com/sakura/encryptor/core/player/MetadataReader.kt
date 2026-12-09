package com.sakura.encryptor.core.player

import android.net.Uri
import com.sakura.encryptor.core.crypto.SkeFileCipher
import com.sakura.encryptor.core.crypto.SkeFormat
import com.sakura.encryptor.core.crypto.SkeHeader
import com.sakura.encryptor.core.media.readRange
import com.sakura.encryptor.core.media.guessMimeFromName
import java.io.File

/**
 * Reads what a container says about itself, for display.
 *
 * The stored block is the container's own copy of the name, type, and size; it
 * survives a damaged file name, which is why it exists. The current values are
 * what this device can tell from the name it currently sees — the two are shown
 * side by side, never merged, because their disagreement is the useful signal.
 *
 * Only the front of the container is read: the block sits within a few hundred
 * bytes of the start, so this costs two small range requests, not a download.
 */
object MetadataReader {

    /**
     * Read the metadata for [uri], or null when the container has none.
     *
     * @param password the container password; empty means it is not available
     *   yet, which is reported as a locked state rather than a failure.
     * @param displayName the name this device currently sees, used for the
     *   "read now" column and as the fallback when no block is stored.
     */
    fun read(
        sourceFactory: CipherBlockSourceFactory,
        uri: Uri,
        password: String,
        displayName: String,
    ): Result {
        if (password.isEmpty()) return Result(locked = true)

        val source = sourceFactory.create(uri)
        try {
            source.open()
            return readFrom(source, password, displayName)
        } finally {
            runCatching { source.close() }
        }
    }

    /**
     * The media kind a container reports about itself, or null when it says
     * nothing.
     *
     * Exists because the listing derives its kind from the file name, and a
     * container whose name lost its extension is not "unsupported" — it is a
     * video whose name no longer says so. One short read answers it.
     */
    fun kindOf(
        sourceFactory: CipherBlockSourceFactory,
        uri: Uri,
        password: String,
    ): MediaKind? {
        if (password.isEmpty()) return null
        val source = sourceFactory.create(uri)
        try {
            source.open()
            return kindFrom(source, password)
        } finally {
            runCatching { source.close() }
        }
    }

    /** [kindOf] over an already-open source. */
    fun kindFrom(source: CipherBlockSource, password: String): MediaKind? {
        val stored = readFrom(source, password, "").stored ?: return null
        val mime = stored["mime"] ?: return null
        return MediaTypes.kindOfMime(mime)
    }

    /** Read from an already-open [source].
     *
     * Separated from [read] so it can be exercised without Android's URI and
     * content-resolver plumbing, which is the part a unit test cannot provide.
     */
    fun readFrom(
        source: CipherBlockSource,
        password: String,
        displayName: String,
    ): Result {
        if (password.isEmpty()) return Result(locked = true)

        val cipherSize = source.cipherSize
        if (cipherSize < SkeFormat.PROBE_SIZE) return Result()

        val probe = source.readRange(0, SkeFormat.PROBE_SIZE)
        if (probe.size < SkeFormat.MAGIC_SIZE ||
            !probe.copyOf(SkeFormat.MAGIC_SIZE).contentEquals(SkeFormat.MAGIC)
        ) {
            return Result()
        }

        // The plaintext size needs the block's position, so parse the header
        // with the envelope rather than the bare probe.
        val header = SkeHeader.parseContainer(probe) { offset, length ->
            source.readRange(offset, length)
        }

        return Result(
            stored = readStoredBlock(source, header, password),
            currentName = displayName,
            currentSize = SkeHeader.plaintextSize(cipherSize, header.bodyOffset),
            currentType = guessMimeFromName(displayName),
        )
    }

    /** The decrypted block, or null when the container carries none. */
    private fun readStoredBlock(
        source: CipherBlockSource,
        header: SkeHeader,
        password: String,
    ): Map<String, String>? {
        if (!header.hasMeta) return null
        // Deliberately not swallowed: a block that fails to decrypt is a real
        // problem, and reporting it as "no metadata" hides it behind a message
        // that reads like a normal answer.
        val ciphertext = source.readRange(header.metaOffset.toLong(), header.metaLength)
        if (ciphertext.size != header.metaLength) {
            throw com.sakura.encryptor.core.crypto.InvalidSkeFileException(
                "Truncated metadata block: ${ciphertext.size} of ${header.metaLength} bytes",
            )
        }
        return SkeFileCipher.decryptMeta(header, ciphertext, password).takeIf { it.isNotEmpty() }
    }

    /** Read from a local file, for callers that already have a path. */
    fun readFile(file: File, password: String, displayName: String): Result {
        if (password.isEmpty()) return Result(locked = true)
        val stored = runCatching { SkeFileCipher.readMeta(file, password) }
            .getOrNull()
            ?.takeIf { it.isNotEmpty() }

        return Result(
            stored = stored,
            currentName = displayName,
            currentSize = file.length().let { size ->
                // Fall back to the container's own geometry when the file is
                // the container itself; the caller passes plaintext length when
                // it knows better.
                runCatching {
                    val bytes = file.inputStream().use { it.readNBytes(SkeFormat.PROBE_SIZE) }
                    val header = SkeHeader.parseContainer(bytes) { offset, length ->
                        file.inputStream().use { stream ->
                            stream.skip(offset)
                            stream.readNBytes(length)
                        }
                    }
                    SkeHeader.plaintextSize(size, header.bodyOffset)
                }.getOrDefault(0L)
            },
            currentType = guessMimeFromName(displayName),
        )
    }

    /**
     * Everything the dialog shows.
     *
     * [locked] is separate from [stored] being null on purpose: "no password
     * yet" and "no metadata in this container" are different messages.
     */
    data class Result(
        val locked: Boolean = false,
        val stored: Map<String, String>? = null,
        val currentName: String = "",
        val currentSize: Long = 0,
        val currentType: String = "",
    )
}
