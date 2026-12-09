package com.sakura.encryptor.core.crypto

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/**
 * A chosen cover has to survive the round trip.
 *
 * The cover is not a separate file: it is the preview payload inside the
 * container's thumbnail envelope, so "did the picker work?" is exactly "does
 * the envelope hold my bytes?". That is checkable on the JVM, which is why the
 * cover path is worth a test even though the picker itself is not.
 */
class CoverEnvelopeTest {

    @get:Rule
    val tmp = TemporaryFolder()

    private val password = "correct horse battery"

    /** A stand-in for an encoded cover: the envelope does not care what the bytes are. */
    private fun coverBytes(size: Int = 512): ByteArray =
        ByteArray(size) { (it % 251).toByte() }

    private fun sourceFile(size: Int = 200_000): File {
        val src = tmp.newFile("movie.mp4")
        src.writeBytes(ByteArray(size) { (it % 97).toByte() })
        return src
    }

    @Test
    fun `a chosen cover is stored and read back unchanged`() {
        val src = sourceFile()
        val dst = File(tmp.root, "movie.mp4.ske")
        val cover = coverBytes()

        SkeFileCipher.encryptFile(src, dst, password, cover)

        val read = SkeFileCipher.decryptThumbnail(dst, password)
        assertNotNull("the envelope should carry a preview", read)
        assertArrayEquals(cover, read)
    }

    @Test
    fun `a different cover replaces the previous one`() {
        val src = sourceFile()
        val first = File(tmp.root, "a.ske")
        val second = File(tmp.root, "b.ske")
        val one = coverBytes(400)
        val two = coverBytes(900)

        SkeFileCipher.encryptFile(src, first, password, one)
        SkeFileCipher.encryptFile(src, second, password, two)

        assertArrayEquals(one, SkeFileCipher.decryptThumbnail(first, password))
        assertArrayEquals(two, SkeFileCipher.decryptThumbnail(second, password))
    }

    @Test
    fun `no cover means an empty envelope, not a broken file`() {
        val src = sourceFile()
        val dst = File(tmp.root, "none.ske")

        SkeFileCipher.encryptFile(src, dst, password, null)

        // The container is still valid; it simply has nothing to preview.
        assertTrue(dst.length() > SkeFormat.HEADER_SIZE)
        assertNull(SkeFileCipher.decryptThumbnail(dst, password))
    }

    /**
     * A cover the decoder refuses must not cost the user their encryption, so
     * the fallback path is "no cover", never "no file".
     */
    @Test
    fun `an empty cover array is treated as no cover`() {
        val src = sourceFile()
        val dst = File(tmp.root, "empty.ske")

        SkeFileCipher.encryptFile(src, dst, password, ByteArray(0))

        assertTrue(dst.length() > SkeFormat.HEADER_SIZE)
        assertNull(SkeFileCipher.decryptThumbnail(dst, password))
    }

    @Test
    fun `the cover does not disturb the payload`() {
        val src = sourceFile(50_000)
        val plain = File(tmp.root, "plain.ske")
        val withCover = File(tmp.root, "cover.ske")
        val cover = coverBytes()

        SkeFileCipher.encryptFile(src, plain, password, null)
        SkeFileCipher.encryptFile(src, withCover, password, cover)

        val restoredPlain = File(tmp.root, "out-plain.mp4")
        val restoredCover = File(tmp.root, "out-cover.mp4")
        SkeFileCipher.decryptFile(plain, restoredPlain, password)
        SkeFileCipher.decryptFile(withCover, restoredCover, password)

        // Both must give back the original bytes: the envelope is additive.
        assertArrayEquals(src.readBytes(), restoredPlain.readBytes())
        assertArrayEquals(src.readBytes(), restoredCover.readBytes())
    }
}
