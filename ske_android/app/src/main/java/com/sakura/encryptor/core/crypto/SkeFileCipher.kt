package com.sakura.encryptor.core.crypto

import com.sakura.encryptor.core.cache.DerivedKeyCache
import java.io.File
import java.io.InputStream
import java.io.RandomAccessFile

/**
 * Whole-file `.ske` encryption / decryption.
 *
 * The header is written last because SHMAC is an HMAC over the prefix, the
 * options block, the envelope and the whole body. Encryption therefore writes
 * a placeholder header, streams the body while feeding the MAC, then seeks
 * back to fill in the prefix and the tag — the same strategy as `crypto.py`.
 */
object SkeFileCipher {

    /**
     * Encrypt [src] into [dst] (both regular files), writing the version 001 layout.
     *
     * @param thumbnail encrypted JPEG preview to store in the envelope; `null`
     *   writes an empty envelope, exactly like a CLI file whose source was not
     *   worth previewing. Use `ThumbnailGenerator` to build one.
     * @param onProgress invoked as `(bytesProcessed, totalBytes)` of plaintext.
     */
    fun encryptFile(
        src: File,
        dst: File,
        password: String,
        thumbnail: ByteArray? = null,
        /** Original name to store inside the container, or null for none. */
        meta: Map<String, String>? = null,
        onProgress: ((Long, Long) -> Unit)? = null,
    ) {
        dst.parentFile?.mkdirs()

        val salt = SkeCrypto.randomBytes(SkeFormat.SALT_SIZE)
        val masterIv = SkeCrypto.randomBytes(SkeFormat.IV_SIZE)
        val iterations = SkeFormat.KDF_ITERATIONS
        val key = SkeCrypto.deriveKey(password, salt, iterations)

        // MAGIC | VERSION | SALT | MASTER_IV, then the options block: both are
        // bound into every block as AAD, so neither can be swapped underneath.
        val headerPrefix = SkeFormat.MAGIC + SkeFormat.VERSION + salt + masterIv
        val options = optionsBlock(key, iterations)
        val aad = headerPrefix + options
        val total = src.length()

        // The envelope is always written, even when empty: THUMB_LEN == 0 is
        // how "no preview" is expressed, and readers locate the body through it.
        val thumbNonce = SkeCrypto.randomBytes(SkeFormat.THUMB_NONCE_SIZE)
        val thumbCipher = if (thumbnail == null || thumbnail.isEmpty()) {
            ByteArray(0)
        } else {
            SkeCrypto.gcmEncrypt(
                key,
                thumbNonce,
                thumbnail,
                thumbnailAad(aad, thumbnail.size + SkeFormat.TAG_SIZE),
            )
        }
        val envelope = SkeFormat.THUMB_MAGIC +
            thumbNonce +
            encodeBigEndian(thumbCipher.size.toLong(), SkeFormat.THUMB_LEN_SIZE) +
            thumbCipher

        // The original name, so a container whose file name gets truncated or
        // rewritten can still say what it holds. Encrypted with the same key and
        // bound by the same AAD as the body. No metadata writes no block at all,
        // which keeps the layout identical to a container that predates it.
        val metaBody = encodeMeta(meta)
        val metaNonce = SkeCrypto.randomBytes(SkeFormat.META_NONCE_SIZE)
        val metaBlock = if (metaBody.isEmpty()) {
            ByteArray(0)
        } else {
            val metaCipher = SkeCrypto.gcmEncrypt(
                key,
                metaNonce,
                metaBody,
                metaAad(aad, metaBody.size + SkeFormat.TAG_SIZE),
            )
            SkeFormat.META_MAGIC +
                metaNonce +
                encodeBigEndian(metaCipher.size.toLong(), SkeFormat.META_LEN_SIZE) +
                metaCipher
        }

        RandomAccessFile(dst, "rw").use { raf ->
            raf.setLength(0)
            raf.write(ByteArray(SkeFormat.HEADER_SIZE)) // placeholder
            raf.write(options)
            raf.write(envelope)
            raf.write(metaBlock)

            val mac = SkeCrypto.newHmac(key)
            mac.update(headerPrefix)
            mac.update(options)
            mac.update(envelope)
            // Covered by SHMAC, so a storage server cannot strip or swap it.
            mac.update(metaBlock)

            val buffer = ByteArray(SkeFormat.CHUNK_SIZE)
            var blockIndex = 0L
            var processed = 0L

            src.inputStream().buffered().use { input ->
                while (true) {
                    val read = readFully(input, buffer)
                    if (read <= 0) break
                    val chunk = if (read == buffer.size) buffer else buffer.copyOf(read)

                    val nonce = SkeCrypto.blockNonce(masterIv, blockIndex)
                    val ct = SkeCrypto.gcmEncrypt(key, nonce, chunk, aad)

                    raf.write(ct)
                    mac.update(ct)

                    processed += read
                    blockIndex++
                    onProgress?.invoke(processed, total)
                }
            }

            raf.seek(0)
            raf.write(headerPrefix)
            raf.write(mac.doFinal().copyOf(SkeFormat.SHMAC_SIZE))
        }
    }

    /**
     * Decrypt [src] into [dst].
     *
     * @throws InvalidSkeFileException for a broken container,
     * @throws SkeDecryptionException  for a wrong password / corrupted payload.
     */
    fun decryptFile(
        src: File,
        dst: File,
        password: String,
        onProgress: ((Long, Long) -> Unit)? = null,
    ) {
        dst.parentFile?.mkdirs()

        val cipherSize = src.length()
        val header: SkeHeader
        val key: ByteArray

        RandomAccessFile(src, "r").use { raf ->
            // Read past the header so the thumbnail envelope can be skipped.
            val headerBytes = ByteArray(SkeFormat.PROBE_SIZE)
            val readHeader = readFully(raf, headerBytes)
            if (readHeader < SkeFormat.HEADER_SIZE) {
                throw InvalidSkeFileException("File too small to be a valid .ske")
            }
            val probe = headerBytes.copyOf(readHeader)
            // The metadata block is variable length and sits between the preview
            // and the body, so the body offset cannot come from the fixed probe
            // alone. Peek for it first, then parse with it.
            val previewLength = previewCipherLength(probe)
            raf.seek((SkeFormat.PROBE_SIZE + previewLength).toLong())
            val metaHead = ByteArray(SkeFormat.META_ENVELOPE_SIZE)
            val readMeta = readFully(raf, metaHead)
            val metaEnvelope = SkeHeader.parseMetaEnvelope(metaHead.copyOf(readMeta), previewLength)

            header = SkeHeader.parse(probe, metaEnvelope)
            key = SkeCrypto.deriveKey(password, header.salt, header.kdfIterations)

            // Fail fast: the password probe costs nothing compared to a block.
            if (!SkeCrypto.constantTimeEquals(header.keyCheck, SkeCrypto.keyCheck(key))) {
                throw SkeDecryptionException("Wrong password.")
            }

            if (cipherSize < header.bodyOffset) {
                throw InvalidSkeFileException("Corrupted thumbnail envelope")
            }

            // SHMAC covers the envelope and the metadata block too, so read them
            // back before seeking to the first block (they may extend past
            // PROBE_SIZE).
            val envelopeStart = SkeFormat.HEADER_SIZE + SkeFormat.OPTIONS_SIZE
            raf.seek(envelopeStart.toLong())
            val envelope = ByteArray(header.bodyOffset - envelopeStart)
            if (readFully(raf, envelope) != envelope.size) {
                throw InvalidSkeFileException("Truncated thumbnail envelope")
            }
            raf.seek(header.bodyOffset.toLong())

            val aad = header.aad
            val mac = SkeCrypto.newHmac(key)
            mac.update(header.raw, 0, SkeFormat.AAD_PREFIX_SIZE)
            mac.update(header.options)
            // `envelope` already spans the preview and the metadata block,
            // because it was sized from the full body offset.
            mac.update(envelope)
            val plainTotal = SkeHeader.plaintextSize(cipherSize, header.bodyOffset)

            dst.outputStream().buffered().use { out ->
                val buffer = ByteArray(SkeFormat.ENC_BLOCK_SIZE)
                var blockIndex = 0L
                var processed = 0L

                while (true) {
                    val read = readFully(raf, buffer)
                    if (read <= 0) break
                    val ct = if (read == buffer.size) buffer else buffer.copyOf(read)
                    mac.update(ct)

                    val nonce = SkeCrypto.blockNonce(header.masterIv, blockIndex)
                    val plaintext = try {
                        SkeCrypto.gcmDecrypt(key, nonce, ct, aad)
                    } catch (e: Exception) {
                        throw SkeDecryptionException(
                            "Decryption failed at block $blockIndex. Wrong password or corrupted file.", e
                        )
                    }
                    out.write(plaintext)

                    processed += plaintext.size
                    blockIndex++
                    onProgress?.invoke(processed, plainTotal)
                }
            }

            val computed = mac.doFinal().copyOf(SkeFormat.SHMAC_SIZE)
            if (!SkeCrypto.constantTimeEquals(computed, header.shmac)) {
                throw SkeDecryptionException("Integrity check failed (SHMAC mismatch). File may be corrupted.")
            }
        }
    }

    /**
     * Decrypt the preview stored in the container's thumbnail envelope.
     *
     * Costs one ~40 KB read instead of a whole-file decrypt, which is what
     * makes previews usable in a list.
     *
     * @return the JPEG bytes, or `null` when the file carries no preview
     *   (`THUMB_LEN == 0`).
     * @throws InvalidSkeFileException for a broken envelope,
     * @throws SkeDecryptionException  for a wrong password / corrupted preview.
     */
    fun decryptThumbnail(src: File, password: String): ByteArray? {
        val header: SkeHeader
        val ciphertext: ByteArray

        RandomAccessFile(src, "r").use { raf ->
            val probe = ByteArray(SkeFormat.PROBE_SIZE)
            val readHeader = readFully(raf, probe)
            if (readHeader < SkeFormat.HEADER_SIZE) {
                throw InvalidSkeFileException("File too small to be a valid .ske")
            }

            header = SkeHeader.parse(probe.copyOf(readHeader))
            if (header.thumbnailLength <= 0) return null

            val available = src.length() - SkeFormat.PROBE_SIZE
            if (header.thumbnailLength > available) {
                throw InvalidSkeFileException("Corrupted thumbnail envelope")
            }
            ciphertext = ByteArray(header.thumbnailLength)
            if (readFully(raf, ciphertext) != ciphertext.size) {
                throw InvalidSkeFileException("Truncated thumbnail envelope")
            }
        }

        return decryptThumbnail(header, ciphertext, password)
    }

    /**
     * Decrypt a preview that was read separately from the container — a range
     * request over HTTP, or the first bytes of an SAF stream.
     */
    internal fun decryptThumbnail(
        header: SkeHeader,
        ciphertext: ByteArray,
        password: String,
    ): ByteArray {
        // Grids decrypt one preview per file; the memo keeps a revisit from
        // paying the KDF again (see DerivedKeyCache).
        val key = DerivedKeyCache.getOrDerive(password, header.salt, header.kdfIterations)
        if (!SkeCrypto.constantTimeEquals(header.keyCheck, SkeCrypto.keyCheck(key))) {
            throw SkeDecryptionException("Wrong password.")
        }

        val aad = thumbnailAad(header.aad, ciphertext.size)
        return try {
            SkeCrypto.gcmDecrypt(key, header.thumbnailNonce, ciphertext, aad)
        } catch (e: Exception) {
            throw SkeDecryptionException(
                "Thumbnail decryption failed. Wrong password or corrupted file.", e
            )
        }
    }

    /** Options block: key check | KDF iterations | reserved flags (zero). */
    private fun optionsBlock(key: ByteArray, iterations: Int): ByteArray {
        val block = ByteArray(SkeFormat.OPTIONS_SIZE)
        SkeCrypto.keyCheck(key).copyInto(block, 0)
        encodeBigEndian(iterations.toLong(), SkeFormat.KDF_ITERATIONS_SIZE)
            .copyInto(block, SkeFormat.KEY_CHECK_SIZE)
        return block
    }

    /**
     * Ciphertext length of the preview, read straight from the probe.
     *
     * Needed before [SkeHeader.parse] can run, because the metadata block's
     * position depends on it.
     */
    private fun previewCipherLength(probe: ByteArray): Int {
        val lengthAt = SkeFormat.HEADER_SIZE + SkeFormat.OPTIONS_SIZE +
            SkeFormat.THUMB_MAGIC_SIZE + SkeFormat.THUMB_NONCE_SIZE
        if (probe.size < lengthAt + SkeFormat.THUMB_LEN_SIZE) return 0
        var parsed = 0L
        for (i in 0 until SkeFormat.THUMB_LEN_SIZE) {
            parsed = (parsed shl 8) or (probe[lengthAt + i].toLong() and 0xFF)
        }
        return if (parsed > Int.MAX_VALUE) 0 else parsed.toInt()
    }

    /**
     * Read the original name stored inside a container, or null when absent.
     *
     * The container carries it as a fallback for the file name: a filesystem can
     * truncate a name and a storage service can rewrite one, while the bytes
     * inside the container survive both. Containers written before the block
     * existed have no copy here and return null, which is why callers keep the
     * encrypted name as the primary source.
     */
    fun readMeta(src: File, password: String): Map<String, String> {
        RandomAccessFile(src, "r").use { raf ->
            val headerBytes = ByteArray(SkeFormat.PROBE_SIZE)
            val readHeader = readFully(raf, headerBytes)
            if (readHeader < SkeFormat.HEADER_SIZE) {
                throw InvalidSkeFileException("File too small to be a valid .ske")
            }
            val probe = headerBytes.copyOf(readHeader)
            val previewLength = previewCipherLength(probe)
            raf.seek((SkeFormat.PROBE_SIZE + previewLength).toLong())
            val metaHead = ByteArray(SkeFormat.META_ENVELOPE_SIZE)
            val readMeta = readFully(raf, metaHead)
            val envelope = SkeHeader.parseMetaEnvelope(metaHead.copyOf(readMeta), previewLength)
                ?: return emptyMap()
            if (envelope.length == 0) return emptyMap()

            val header = SkeHeader.parse(probe, envelope)
            val key = SkeCrypto.deriveKey(password, header.salt, header.kdfIterations)
            if (!SkeCrypto.constantTimeEquals(header.keyCheck, SkeCrypto.keyCheck(key))) {
                throw SkeDecryptionException("Wrong password.")
            }

            val ciphertext = ByteArray(envelope.length)
            if (readFully(raf, ciphertext) != ciphertext.size) {
                throw InvalidSkeFileException("Truncated metadata block")
            }

            val plain = try {
                SkeCrypto.gcmDecrypt(
                    key,
                    envelope.nonce,
                    ciphertext,
                    metaAad(header.aad, envelope.length),
                )
            } catch (e: Exception) {
                // A block that will not decrypt is reported, not ignored: the
                // caller may still use the file name, but it should know.
                throw SkeDecryptionException("Metadata decryption failed.", e)
            }
            return parseMetaJson(plain.toString(Charsets.UTF_8))
        }
    }

    /**
     * Decrypt the metadata block's ciphertext with a header already parsed.
     *
     * Split out from [readMeta] so a caller working through a range source —
     * which never has the whole file in hand — can reuse the same derivation
     * and AAD instead of duplicating the format's details.
     */
    fun decryptMeta(
        header: SkeHeader,
        ciphertext: ByteArray,
        password: String,
    ): Map<String, String> {
        if (ciphertext.size != header.metaLength) {
            throw InvalidSkeFileException("Truncated metadata block")
        }
        val key = SkeCrypto.deriveKey(password, header.salt, header.kdfIterations)
        if (!SkeCrypto.constantTimeEquals(header.keyCheck, SkeCrypto.keyCheck(key))) {
            throw SkeDecryptionException("Wrong password.")
        }
        val plain = try {
            SkeCrypto.gcmDecrypt(
                key,
                header.metaNonce,
                ciphertext,
                metaAad(header.aad, header.metaLength),
            )
        } catch (e: Exception) {
            throw SkeDecryptionException("Metadata decryption failed.", e)
        }
        return parseMetaJson(plain.toString(Charsets.UTF_8))
    }

    /**
     * Minimal JSON object reader for the metadata block.
     *
     * Hand-rolled rather than `org.json.JSONObject`: that class is an Android
     * framework type, so it is a stub under JVM unit tests and would silently
     * return an empty map — which reads exactly like "no metadata" and is how
     * the block appeared broken while it was being written correctly.
     *
     * Values are **not** all strings. The Python writer serialises `size` as a
     * number (`{"size":153600}`), so a parser that only accepts quoted values
     * drops the whole object and reports "no metadata" for a container that has
     * it. Scalars are therefore read as text and returned as such: the panel
     * only displays them, and `size` is parsed on the way out.
     */
    private fun parseMetaJson(text: String): Map<String, String> {
        val trimmed = text.trim()
        if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return emptyMap()
        val out = LinkedHashMap<String, String>()
        var i = 1
        val end = trimmed.length - 1
        while (i < end) {
            // Skip whitespace and the separator between pairs.
            while (i < end && (trimmed[i].isWhitespace() || trimmed[i] == ',')) i++
            if (i >= end) break
            if (trimmed[i] != '"') return emptyMap()
            val key = StringBuilder()
            i = readJsonString(trimmed, i, key) ?: return emptyMap()
            while (i < end && trimmed[i].isWhitespace()) i++
            if (i >= end || trimmed[i] != ':') return emptyMap()
            i++
            while (i < end && trimmed[i].isWhitespace()) i++

            // A value is either a quoted string or a bare scalar. The writer
            // emits numbers for `size`, so both forms have to be accepted.
            if (i < end && trimmed[i] == '"') {
                val value = StringBuilder()
                i = readJsonString(trimmed, i, value) ?: return emptyMap()
                out[key.toString()] = value.toString()
            } else {
                val start = i
                while (i < end && trimmed[i] != ',' && trimmed[i] != '}') i++
                val raw = trimmed.substring(start, i).trim()
                // Nested objects and arrays are not part of this format; a
                // container carrying one is not something to half-parse.
                if (raw.startsWith("{") || raw.startsWith("[")) return emptyMap()
                if (raw.isNotEmpty() && raw != "null") out[key.toString()] = raw
            }
        }
        return out
    }

    /** Read a quoted JSON string starting at [start]; returns the index after it. */
    private fun readJsonString(text: String, start: Int, into: StringBuilder): Int? {
        if (start >= text.length || text[start] != '"') return null
        var i = start + 1
        while (i < text.length) {
            when (val c = text[i]) {
                '"' -> return i + 1
                '\\' -> {
                    i++
                    if (i >= text.length) return null
                    when (val esc = text[i]) {
                        '"' -> into.append('"')
                        '\\' -> into.append('\\')
                        '/' -> into.append('/')
                        'n' -> into.append('\n')
                        'r' -> into.append('\r')
                        't' -> into.append('\t')
                        'b' -> into.append('\b')
                        'f' -> into.append('\u000C')
                        'u' -> {
                            if (i + 4 >= text.length) return null
                            val code = text.substring(i + 1, i + 5).toIntOrNull(16) ?: return null
                            into.append(code.toChar())
                            i += 4
                        }
                        else -> into.append(esc)
                    }
                    i++
                }
                else -> { into.append(c); i++ }
            }
        }
        return null
    }

    /** AAD for the envelope: header prefix + options + "SKETH" + ciphertext length. */
    private fun thumbnailAad(aad: ByteArray, cipherLength: Int): ByteArray =
        aad + SkeFormat.THUMB_MAGIC + encodeBigEndian(cipherLength.toLong(), SkeFormat.THUMB_LEN_SIZE)

    /** AAD for the metadata block: header prefix + options + "SKEM" + length. */
    private fun metaAad(aad: ByteArray, cipherLength: Int): ByteArray =
        aad + SkeFormat.META_MAGIC + encodeBigEndian(cipherLength.toLong(), SkeFormat.META_LEN_SIZE)

    /**
     * Serialise metadata to the block body, or an empty array for none.
     *
     * Keys are sorted and there is no whitespace, matching the Python and
     * JavaScript writers: the same metadata must produce the same bytes, or a
     * re-encryption would differ for no reason.
     */
    private fun encodeMeta(meta: Map<String, String>?): ByteArray {
        // Note: `isNullOrEmpty` is for Collections, not Maps — on a Map it is
        // always true, which would silently write no block at all.
        if (meta == null || meta.isEmpty()) return ByteArray(0)
        val json = meta.toSortedMap().entries.joinToString(",", "{", "}") { (k, v) ->
            "${jsonString(k)}:${jsonString(v)}"
        }
        return json.toByteArray(Charsets.UTF_8)
    }

    /** Minimal JSON string escaping; enough for names and MIME types. */
    private fun jsonString(value: String): String {
        val out = StringBuilder(value.length + 2).append('"')
        for (c in value) {
            when (c) {
                '"' -> out.append("\\\"")
                '\\' -> out.append("\\\\")
                '\n' -> out.append("\\n")
                '\r' -> out.append("\\r")
                '\t' -> out.append("\\t")
                '\b' -> out.append("\\b")
                '\u000C' -> out.append("\\f")
                else -> if (c < ' ') out.append("\\u%04x".format(c.code)) else out.append(c)
            }
        }
        return out.append('"').toString()
    }

    /** Big-endian fixed-width integer, matching the Python `int.to_bytes` calls. */
    private fun encodeBigEndian(value: Long, size: Int): ByteArray =
        ByteArray(size) { i -> (value ushr (8 * (size - 1 - i))).toByte() }

    internal fun readFully(input: InputStream, buffer: ByteArray): Int {
        var offset = 0
        while (offset < buffer.size) {
            val read = input.read(buffer, offset, buffer.size - offset)
            if (read < 0) break
            offset += read
        }
        return offset
    }

    internal fun readFully(raf: RandomAccessFile, buffer: ByteArray): Int {
        var offset = 0
        while (offset < buffer.size) {
            val read = raf.read(buffer, offset, buffer.size - offset)
            if (read < 0) break
            offset += read
        }
        return offset
    }
}

/**
 * Random-access block decrypter used by the streaming player.
 *
 * Unlike [SkeFileCipher.decryptFile] this never verifies the whole-file header
 * tag (that would require reading the entire file); the per-block GCM tag is
 * enough to detect a wrong password or a tampered block.
 */
class SkeBlockDecryptor(private val header: SkeHeader, private val key: ByteArray) {

    private val aad: ByteArray = header.aad

    /** Decrypt ciphertext block [blockIndex] (tag included) into plaintext. */
    fun decryptBlock(blockIndex: Long, ciphertext: ByteArray): ByteArray {
        val nonce = SkeCrypto.blockNonce(header.masterIv, blockIndex)
        return try {
            SkeCrypto.gcmDecrypt(key, nonce, ciphertext, aad)
        } catch (e: Exception) {
            throw SkeDecryptionException(
                "Decryption failed at block $blockIndex. Wrong password or corrupted file.", e
            )
        }
    }

    companion object {
        fun create(header: SkeHeader, password: String): SkeBlockDecryptor {
            val key = DerivedKeyCache.getOrDerive(password, header.salt, header.kdfIterations)
            if (!SkeCrypto.constantTimeEquals(header.keyCheck, SkeCrypto.keyCheck(key))) {
                throw SkeDecryptionException("Wrong password.")
            }
            return SkeBlockDecryptor(header, key)
        }
    }
}
