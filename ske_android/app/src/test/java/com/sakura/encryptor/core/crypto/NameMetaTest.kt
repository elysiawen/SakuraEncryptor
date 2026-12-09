package com.sakura.encryptor.core.crypto

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/**
 * The name metadata block.
 *
 * A container stores the original name twice: in the encrypted file name, and in
 * an encrypted block inside it. The second copy exists because the first is
 * fragile — a filesystem truncates long names, a storage service rewrites them,
 * a stray rename destroys them — while the bytes inside the container survive
 * all of that.
 *
 * The block is variable length and sits between the preview and the body, so a
 * reader that ignores it computes the wrong body offset and decrypts to noise.
 * That is the failure these tests exist to catch.
 */
class NameMetaTest {

    @get:Rule
    val tmp = TemporaryFolder()

    private val password = "correct horse battery"

    /** A fresh source file; the name is unique so one test can make several. */
    private fun sourceFile(size: Int = 200_000): File {
        val src = File(tmp.root, "movie-${counter.incrementAndGet()}.mp4")
        src.writeBytes(ByteArray(size) { (it % 97).toByte() })
        return src
    }

    private val counter = java.util.concurrent.atomic.AtomicInteger()

    private fun encrypt(src: File, meta: Map<String, String>?): File {
        val dst = File(tmp.root, "${src.name}.ske")
        SkeFileCipher.encryptFile(src, dst, password, thumbnail = null, meta = meta)
        return dst
    }

    @Test
    fun `the stored name comes back`() {
        val src = sourceFile()
        val container = encrypt(src, mapOf("name" to "我的电影 第一季.mkv"))

        assertEquals("我的电影 第一季.mkv", SkeFileCipher.readMeta(container, password)["name"])
    }

    @Test
    fun `a container without metadata reports nothing`() {
        // Containers written before the block existed must not be an error: an
        // empty map is how the caller knows to use the file name.
        val container = encrypt(sourceFile(), meta = null)

        assertTrue(SkeFileCipher.readMeta(container, password).isEmpty())
    }

    @Test
    fun `metadata survives a destroyed file name`() {
        // The whole point. Rename the container to garbage, then recover the
        // name from inside it and check the body still decrypts.
        val src = sourceFile()
        val container = encrypt(src, mapOf("name" to "我的电影.mkv"))
        val broken = File(tmp.root, "BROKEN.ske")
        assertTrue(container.renameTo(broken))

        assertEquals("我的电影.mkv", SkeFileCipher.readMeta(broken, password)["name"])

        val out = File(tmp.root, "out.bin")
        SkeFileCipher.decryptFile(broken, out, password)
        assertTrue(out.readBytes().contentEquals(src.readBytes()))
    }

    @Test
    fun `the body offset accounts for the block`() {
        // Without this, every block read lands mid-block and the file decrypts
        // to noise — the failure mode this block makes possible.
        val plain = encrypt(sourceFile(), meta = null)
        val withMeta = encrypt(sourceFile(), mapOf("name" to "a-very-long-name-indeed.mkv"))

        val plainHeader = SkeHeader.parse(plain.readBytes().copyOf(SkeFormat.PROBE_SIZE))
        val metaHeader = SkeHeader.parse(
            withMeta.readBytes().copyOf(SkeFormat.PROBE_SIZE),
            readEnvelope(withMeta),
        )

        assertFalse(plainHeader.hasMeta)
        assertTrue(metaHeader.hasMeta)
        assertTrue(metaHeader.bodyOffset > plainHeader.bodyOffset)
    }

    @Test
    fun `metadata is not readable without the password`() {
        val container = encrypt(sourceFile(), mapOf("name" to "secret.mkv"))

        val failed = runCatching { SkeFileCipher.readMeta(container, "not-the-password") }
        assertTrue("wrong password must be rejected", failed.isFailure)
    }

    @Test
    fun `the name never appears in the container bytes`() {
        val name = "绝密项目计划书.docx"
        val container = encrypt(sourceFile(), mapOf("name" to name))

        val raw = container.readBytes().toString(Charsets.ISO_8859_1)
        assertFalse(raw.contains(name))
    }

    @Test
    fun `a cover and metadata coexist`() {
        // Both blocks are independent; neither may swallow the other.
        val src = sourceFile()
        val dst = File(tmp.root, "both.ske")
        val cover = ByteArray(512) { (it % 251).toByte() }
        SkeFileCipher.encryptFile(src, dst, password, thumbnail = cover, meta = mapOf("name" to "x.mkv"))

        assertEquals("x.mkv", SkeFileCipher.readMeta(dst, password)["name"])
        val out = File(tmp.root, "both.bin")
        SkeFileCipher.decryptFile(dst, out, password)
        assertTrue(out.readBytes().contentEquals(src.readBytes()))
    }

    @Test
    fun `an oversized length is refused`() {
        // The length is attacker-controlled. A reader that trusts it would try to
        // allocate gigabytes.
        val head = SkeFormat.META_MAGIC +
            ByteArray(SkeFormat.META_NONCE_SIZE) { 1 } +
            byteArrayOf(0xFF.toByte(), 0xFF.toByte(), 0xFF.toByte(), 0xFF.toByte(), 0xFF.toByte())

        val failed = runCatching { SkeHeader.parseMetaEnvelope(head, 0) }
        assertTrue("an absurd length must be refused", failed.isFailure)
    }

    @Test
    fun `a missing block reads as absent, not as an error`() {
        assertNull(SkeHeader.parseMetaEnvelope(ByteArray(SkeFormat.META_ENVELOPE_SIZE), 0))
    }

    @Test
    fun `an empty envelope length means no block`() {
        val head = SkeFormat.META_MAGIC +
            ByteArray(SkeFormat.META_NONCE_SIZE) +
            ByteArray(SkeFormat.META_LEN_SIZE)
        val envelope = SkeHeader.parseMetaEnvelope(head, 0)

        assertEquals(0, envelope?.length)
        assertEquals(SkeFormat.META_ENVELOPE_SIZE, envelope?.blockLength)
    }

    /**
     * `parseContainer` must find the block on its own.
     *
     * Every read path used to call `parse(probe)` directly, which leaves the
     * body offset at the fixed 99 bytes: the metadata block then decrypts as
     * the first body block, fails the GCM check, and the player reports a wrong
     * password for a file whose password is correct. This test pins the helper
     * that fixes it.
     */
    @Test
    fun `parseContainer finds the block without being told where it is`() {
        val container = encrypt(sourceFile(), mapOf("name" to "movie.mkv"))
        val bytes = container.readBytes()
        val probe = bytes.copyOf(SkeFormat.PROBE_SIZE)

        // No envelope passed in: the helper has to peek for it.
        val header = SkeHeader.parseContainer(probe) { offset, length ->
            val end = minOf(offset + length, bytes.size.toLong()).toInt()
            bytes.copyOfRange(offset.toInt(), end)
        }

        assertTrue("the helper must see the block", header.hasMeta)
        assertTrue("the body must start after the block", header.bodyOffset > SkeFormat.PROBE_SIZE)
        // And it must agree with a parse that was handed the envelope directly.
        val explicit = SkeHeader.parse(probe, readEnvelope(container))
        assertEquals(explicit.bodyOffset, header.bodyOffset)
    }

    @Test
    fun `parseContainer leaves an old container at the fixed probe`() {
        val container = encrypt(sourceFile(), meta = null)
        val bytes = container.readBytes()
        val header = SkeHeader.parseContainer(bytes.copyOf(SkeFormat.PROBE_SIZE)) { offset, length ->
            val end = minOf(offset + length, bytes.size.toLong()).toInt()
            bytes.copyOfRange(offset.toInt(), end)
        }

        assertFalse(header.hasMeta)
        assertEquals(SkeFormat.PROBE_SIZE, header.bodyOffset)
    }

    /** Peek the metadata envelope the same way the decrypt path does. */
    private fun readEnvelope(container: File): SkeHeader.Companion.MetaEnvelope? {
        val probe = container.readBytes().copyOf(SkeFormat.PROBE_SIZE)
        val lengthAt = SkeFormat.HEADER_SIZE + SkeFormat.OPTIONS_SIZE +
            SkeFormat.THUMB_MAGIC_SIZE + SkeFormat.THUMB_NONCE_SIZE
        var previewLength = 0L
        for (i in 0 until SkeFormat.THUMB_LEN_SIZE) {
            previewLength = (previewLength shl 8) or (probe[lengthAt + i].toLong() and 0xFF)
        }
        val at = SkeFormat.PROBE_SIZE + previewLength.toInt()
        val head = container.readBytes().copyOfRange(at, at + SkeFormat.META_ENVELOPE_SIZE)
        return SkeHeader.parseMetaEnvelope(head, previewLength.toInt())
    }
}
