package com.sakura.encryptor.core.player

import com.sakura.encryptor.core.crypto.SkeFileCipher
import com.sakura.encryptor.core.crypto.SkeFormat
import com.sakura.encryptor.core.crypto.SkeHeader
import com.sakura.encryptor.core.media.guessMimeFromName
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/**
 * The values the metadata panel displays.
 *
 * The panel shows two sets of facts side by side — what the container stores and
 * what this device reads now — and the interesting case is when they disagree.
 * These tests pin the numbers, not the layout.
 */
class MetadataReaderTest {

    @get:Rule
    val tmp = TemporaryFolder()

    private val password = "correct horse battery"

    private fun encrypt(meta: Map<String, String>?, name: String = "movie.mkv"): File {
        val src = File(tmp.root, name)
        src.writeBytes(ByteArray(120_000) { (it % 89).toByte() })
        val dst = File(tmp.root, "${name}.ske")
        SkeFileCipher.encryptFile(src, dst, password, thumbnail = null, meta = meta)
        return dst
    }

    @Test
    fun `the plaintext size is the original length, not the container length`() {
        val container = encrypt(mapOf("name" to "movie.mkv", "size" to "120000"))
        val result = MetadataReader.readFile(container, password, "movie.mkv")

        assertEquals("120000", result.stored?.get("size"))
        // The container is larger by the header and the tags; reporting that
        // number here would make every file look truncated.
        assertTrue(result.currentSize < container.length())
        assertEquals(120_000L, result.currentSize)
    }

    @Test
    fun `a damaged name still shows what the container remembers`() {
        val container = encrypt(mapOf("name" to "real-name.mkv", "mime" to "video/x-matroska"))

        // The file name is gone; only the block can answer.
        val renamed = File(tmp.root, "BROKEN.ske")
        container.renameTo(renamed)
        val result = MetadataReader.readFile(renamed, password, "BROKEN.ske")

        assertEquals("real-name.mkv", result.stored?.get("name"))
        assertEquals("video/x-matroska", result.stored?.get("mime"))
        // And the derived type is honestly wrong, which is the point of showing both.
        assertEquals("application/octet-stream", result.currentType)
    }

    @Test
    fun `an old container reports no stored block rather than an error`() {
        val container = encrypt(meta = null)
        val result = MetadataReader.readFile(container, password, "movie.mkv")
        assertNull("no block means null, not an empty map", result.stored)
        assertEquals(120_000L, result.currentSize)
    }

    @Test
    fun `a missing password is reported as locked`() {
        val container = encrypt(mapOf("name" to "movie.mkv"))
        val result = MetadataReader.readFile(container, "", "movie.mkv")
        assertTrue(result.locked)
        assertNull(result.stored)
    }

    @Test
    fun `the derived type follows the name`() {
        assertEquals("video/x-matroska", guessMimeFromName("a.mkv"))
        assertEquals("image/jpeg", guessMimeFromName("a.JPEG"))
        assertEquals("application/octet-stream", guessMimeFromName("a.unknown"))
        assertEquals("application/octet-stream", guessMimeFromName("no-extension"))
        // A query string must not become part of the extension.
        assertEquals("video/mp4", guessMimeFromName("a.mp4?token=abc"))
    }
}
