package com.sakura.encryptor.core.player

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.RandomAccessFile

/**
 * Metadata read from a container the **Python** client wrote.
 *
 * Every other test here encrypts with the Android writer, so a shared bug in
 * writer and reader would cancel out and still pass. Real files are written by
 * the other clients, and the format is only as good as its agreement across
 * them — `gen_vectors.py` exists for exactly this reason.
 */
class MetadataCrossClientTest {

    @get:Rule
    val tmp = TemporaryFolder()

    /** The password `gen_vectors.py` uses for every CLI vector. */
    private val password = "sakura-test-密码-123"

    private fun resourceBytes(path: String): ByteArray =
        javaClass.classLoader!!.getResourceAsStream(path)?.readBytes()
            ?: error("Missing test resource: $path")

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

    @Test
    fun `a python container yields its stored metadata`() {
        val enc = File(tmp.root, "cli_meta.ske").apply {
            writeBytes(resourceBytes("vectors/cli_meta.ske"))
        }
        val expected = resourceBytes("vectors/cli_meta.txt")

        val source = FileSource(enc)
        source.open()
        val result = try {
            MetadataReader.readFrom(source, password, "cli_meta.txt")
        } finally {
            source.close()
        }

        assertNotNull("the Python writer's block must be readable", result.stored)
        assertEquals("cli_meta.txt", result.stored?.get("name"))
        assertEquals(expected.size.toString(), result.stored?.get("size"))
        // And the geometry must agree with the stored length, or the panel would
        // report a truncation that never happened.
        assertEquals(expected.size.toLong(), result.currentSize)
    }
}
