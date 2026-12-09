package com.sakura.encryptor.core.player

import com.sakura.encryptor.core.crypto.SkeFileCipher
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.RandomAccessFile

/**
 * `MetadataReader.read`, the path the players actually use.
 *
 * It goes through a [CipherBlockSource] rather than a `File`, which is where a
 * metadata read can silently disagree with `SkeFileCipher.readMeta`: a wrong
 * offset or a swallowed exception looks exactly like "this container has no
 * metadata".
 */
class MetadataReaderSourceTest {

    @get:Rule
    val tmp = TemporaryFolder()

    private val password = "correct horse battery"

    private fun encrypt(meta: Map<String, String>?): File {
        val src = File(tmp.root, "movie.mkv")
        src.writeBytes(ByteArray(150_000) { (it % 83).toByte() })
        val dst = File(tmp.root, "movie.ske")
        SkeFileCipher.encryptFile(src, dst, password, thumbnail = null, meta = meta)
        return dst
    }

    /** A source over a plain file, standing in for SAF or HTTP. */
    private class FileSource(private val file: File) : CipherBlockSource {
        private var raf: RandomAccessFile? = null
        override fun open() {
            raf = RandomAccessFile(file, "r")
        }
        override val cipherSize: Long get() = raf?.length() ?: -1
        override fun read(position: Long, buffer: ByteArray, offset: Int, length: Int): Int {
            val f = raf ?: throw IllegalStateException("not open")
            f.seek(position)
            return f.read(buffer, offset, length)
        }
        override fun close() {
            raf?.close()
            raf = null
        }
    }

    private fun read(container: File, name: String = "movie.mkv"): MetadataReader.Result {
        val source = FileSource(container)
        source.open()
        return try {
            MetadataReader.readFrom(source, password, name)
        } finally {
            source.close()
        }
    }

    @Test
    fun `the stored block is read through a source`() {
        val container = encrypt(mapOf("name" to "real-name.mkv", "mime" to "video/x-matroska", "size" to "150000"))
        val result = read(container)

        assertNotNull("the block must be found", result.stored)
        assertEquals("real-name.mkv", result.stored?.get("name"))
        assertEquals("video/x-matroska", result.stored?.get("mime"))
        assertEquals("150000", result.stored?.get("size"))
    }

    @Test
    fun `the plaintext size comes from the container geometry`() {
        val container = encrypt(mapOf("name" to "movie.mkv"))
        val result = read(container)
        assertEquals(150_000L, result.currentSize)
        assertTrue("container is larger than the plaintext", container.length() > result.currentSize)
    }

    @Test
    fun `an old container reports no block`() {
        val container = encrypt(meta = null)
        val result = read(container)
        assertEquals(null, result.stored)
        assertEquals(150_000L, result.currentSize)
    }

    /**
     * A container that carries a preview *and* metadata.
     *
     * This is the combination real files have, and it is where an offset bug
     * hides: with no preview the block sits at a fixed 99 bytes, so a wrong
     * preview length is invisible. With one, the block moves.
     */
    @Test
    fun `a preview does not shift the block out of reach`() {
        val src = File(tmp.root, "cover.mkv")
        src.writeBytes(ByteArray(150_000) { (it % 83).toByte() })
        val dst = File(tmp.root, "cover.ske")
        // A JPEG-ish blob; the cipher only wraps it, it never decodes it.
        val thumbnail = ByteArray(4096) { (it % 251).toByte() }
        SkeFileCipher.encryptFile(
            src,
            dst,
            password,
            thumbnail = thumbnail,
            meta = mapOf("name" to "cover.mkv", "mime" to "video/x-matroska", "size" to "150000"),
        )

        val result = read(dst, "cover.mkv")
        assertNotNull("the block must still be found behind the preview", result.stored)
        assertEquals("cover.mkv", result.stored?.get("name"))
        assertEquals("video/x-matroska", result.stored?.get("mime"))
        assertEquals(150_000L, result.currentSize)
    }
}
