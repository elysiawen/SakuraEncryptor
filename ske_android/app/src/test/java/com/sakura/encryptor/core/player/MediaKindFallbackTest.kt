package com.sakura.encryptor.core.player

import com.sakura.encryptor.core.crypto.SkeFileCipher
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.RandomAccessFile

/**
 * A container whose file name no longer says what it holds.
 *
 * Stripping the extension from `movie.mkv` is enough to break the old
 * behaviour: the listing derives its kind from the name, gets `OTHER`, and
 * refuses to play a perfectly good video. The container stores its own type, so
 * the honest answer is available — it just was not being asked for.
 */
class MediaKindFallbackTest {

    @get:Rule
    val tmp = TemporaryFolder()

    private val password = "correct horse battery"

    private fun container(meta: Map<String, String>?, size: Int = 40_000): File {
        val src = File(tmp.root, "src.bin")
        src.writeBytes(ByteArray(size) { (it % 71).toByte() })
        val dst = File(tmp.root, "container.ske")
        SkeFileCipher.encryptFile(src, dst, password, thumbnail = null, meta = meta)
        return dst
    }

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

    private fun kindOf(file: File): MediaKind? {
        val source = FileSource(file)
        source.open()
        return try {
            MetadataReader.kindFrom(source, password)
        } finally {
            source.close()
        }
    }

    @Test
    fun `a stored type answers when the name cannot`() {
        // The name is `container.ske` — no media extension at all, so the
        // name-based path reports OTHER.
        assertEquals(MediaKind.OTHER, MediaTypes.kindOf("container.ske"))

        val file = container(mapOf("name" to "movie.mkv", "mime" to "video/x-matroska"))
        assertEquals(MediaKind.VIDEO, kindOf(file))
    }

    @Test
    fun `every stored kind maps through`() {
        assertEquals(MediaKind.VIDEO, kindOf(container(mapOf("mime" to "video/x-matroska"))))
        assertEquals(MediaKind.AUDIO, kindOf(container(mapOf("mime" to "audio/flac"))))
        assertEquals(MediaKind.IMAGE, kindOf(container(mapOf("mime" to "image/jpeg"))))
        // A stored type that is not media stays OTHER; the fallback must not
        // invent a kind just because something was stored.
        assertEquals(MediaKind.OTHER, kindOf(container(mapOf("mime" to "text/plain"))))
    }

    @Test
    fun `a container with no block is not guessed at`() {
        assertEquals(null, kindOf(container(meta = null)))
    }

    @Test
    fun `kindOfMime maps a type to a kind`() {
        assertEquals(MediaKind.VIDEO, MediaTypes.kindOfMime("video/mp4"))
        assertEquals(MediaKind.AUDIO, MediaTypes.kindOfMime("audio/mpeg"))
        assertEquals(MediaKind.IMAGE, MediaTypes.kindOfMime("image/png"))
        assertEquals(MediaKind.OTHER, MediaTypes.kindOfMime("application/octet-stream"))
        assertEquals(MediaKind.OTHER, MediaTypes.kindOfMime(""))
        // Case must not matter: a container written elsewhere may differ.
        assertEquals(MediaKind.VIDEO, MediaTypes.kindOfMime("VIDEO/MP4"))
    }
}
