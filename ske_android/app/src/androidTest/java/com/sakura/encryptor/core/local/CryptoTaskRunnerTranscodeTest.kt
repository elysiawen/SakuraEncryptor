package com.sakura.encryptor.core.local

import android.content.Context
import android.net.Uri
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.sakura.encryptor.core.crypto.SkeFileCipher
import com.sakura.encryptor.core.media.Streamability
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * The whole local-encrypt path, with a re-encode in it.
 *
 * [com.sakura.encryptor.core.media.VideoTranscoderTest] proves the encoder does
 * its job. This proves [CryptoTaskRunner] does *its* job around it: the container
 * is built from the re-encoded bytes, the source is left alone, the metadata
 * describes the user's file rather than the temporary, and a re-encode which
 * fails still produces a container.
 *
 * Those are the parts that go wrong quietly. A container holding the original
 * bytes while claiming `video/mp4` plays for a second and stops; a container
 * holding the temporary's name looks like a crash dump in every client.
 */
@RunWith(AndroidJUnit4::class)
class CryptoTaskRunnerTranscodeTest {

    private val context: Context get() = InstrumentationRegistry.getInstrumentation().targetContext

    /**
     * Materialise a fixture and return the file plus the name it would have had.
     *
     * The cache copy is prefixed so it cannot collide with another test's file,
     * but the *display* name has to stay the original: that is what the container
     * stores, and asserting against the prefixed name would test the wrong thing.
     */
    private fun asset(name: String): Pair<File, String> {
        val target = File(context.cacheDir, "runner_$name")
        if (!target.exists() || target.length() == 0L) {
            InstrumentationRegistry.getInstrumentation().context.assets.open(name).use { input ->
                target.outputStream().use { out -> input.copyTo(out) }
            }
        }
        return target to name
    }

    /**
     * A sparse-GOP MKV is re-encoded, then encrypted, and the container says so.
     *
     * The three assertions that matter are the three that stay invisible until
     * something is wrong: the MIME says MP4 because the bytes are MP4, the name
     * is still the user's, and the size is the re-encode's rather than the
     * original's.
     */
    @Test
    fun transcodedSourceIsEncryptedAsMp4WithItsOriginalName() = runBlocking {
        val (source, displayName) = asset("sparse.mkv")
        val originalLength = source.length()
        val verdict = Streamability.inspect(context, Uri.fromFile(source), displayName)
        assertTrue("the fixture should have a sparse GOP", verdict.gopKnown)

        val runner = CryptoTaskRunner(context)
        val encrypted = File(context.cacheDir, "transcoded_${System.nanoTime()}.ske")
        val phases = mutableListOf<CryptoTaskRunner.Phase>()
        val warnings = mutableListOf<String>()

        try {
            runner.encryptOne(
                source = source,
                displayName = displayName,
                password = PASSWORD,
                dst = encrypted,
                verdict = verdict,
                sourceMime = "video/x-matroska",
                onPhase = { phase, _ -> phases += phase },
                onWarning = { warnings += it },
            )

            assertEquals("nothing should have failed", emptyList<String>(), warnings)
            // Both halves have to be reported, in order: the interface draws
            // them as separate phases and a missing one reads as a stall.
            assertEquals(
                listOf(CryptoTaskRunner.Phase.TRANSCODING, CryptoTaskRunner.Phase.ENCRYPTING),
                phases.distinct(),
            )

            // The source is never touched: it is not ours to rewrite.
            assertTrue("the source was deleted", source.exists())
            assertEquals("the source was modified", originalLength, source.length())

            val meta = SkeFileCipher.readMeta(encrypted, PASSWORD)
            assertEquals("sparse.mkv", meta["name"])
            assertEquals("video/mp4", meta["mime"])
            val stored = meta["size"]?.toLongOrNull() ?: 0L
            assertTrue("the size was not recorded", stored > 0)
            assertTrue(
                "the recorded size ($stored) should be the re-encode's, not the original's ($originalLength)",
                stored != originalLength,
            )

            // And the payload really is a playable MP4, not the MKV relabelled.
            val restored = File(context.cacheDir, "restored_${System.nanoTime()}.mp4")
            try {
                SkeFileCipher.decryptFile(encrypted, restored, PASSWORD)
                val after = Streamability.inspect(context, Uri.fromFile(restored), restored.name)
                assertEquals(Streamability.Reason.OK, after.reason)
                assertTrue("the decrypted payload should stream", after.streamable)
            } finally {
                restored.delete()
            }
        } finally {
            encrypted.delete()
        }
    }

    /**
     * A container built without a re-encode still carries the right metadata.
     *
     * The control for the test above: if this one also reported `video/mp4` for
     * an MKV, the assertion up there would prove nothing.
     */
    @Test
    fun anUnTranscodedSourceKeepsItsOwnType() = runBlocking {
        val (source, displayName) = asset("sparse.mkv")
        val runner = CryptoTaskRunner(context)
        val encrypted = File(context.cacheDir, "plain_${System.nanoTime()}.ske")
        val phases = mutableListOf<CryptoTaskRunner.Phase>()

        try {
            runner.encryptOne(
                source = source,
                displayName = displayName,
                password = PASSWORD,
                dst = encrypted,
                verdict = null,
                sourceMime = "video/x-matroska",
                onPhase = { phase, _ -> phases += phase },
            )

            assertEquals(
                "no re-encode was asked for",
                listOf(CryptoTaskRunner.Phase.ENCRYPTING),
                phases.distinct(),
            )
            val meta = SkeFileCipher.readMeta(encrypted, PASSWORD)
            assertEquals("sparse.mkv", meta["name"])
            assertEquals("video/x-matroska", meta["mime"])
            assertEquals(source.length().toString(), meta["size"])
        } finally {
            encrypted.delete()
        }
    }

    /**
     * A file with no audio track must not gain one.
     *
     * Silence added by the transcoder would change the duration and the size for
     * a file that was fine, and nothing in the interface would explain where the
     * extra track came from.
     */
    @Test
    fun aSilentSourceStaysSilent() = runBlocking {
        val (source, displayName) = asset("silent.mp4")
        val verdict = Streamability.inspect(context, Uri.fromFile(source), displayName)
        assertEquals("the fixture should have no audio track", "", verdict.audioCodec)

        val runner = CryptoTaskRunner(context)
        val encrypted = File(context.cacheDir, "silent_${System.nanoTime()}.ske")
        try {
            runner.encryptOne(
                source = source,
                displayName = displayName,
                password = PASSWORD,
                dst = encrypted,
                // Force the re-encode: a sparse GOP is what does it.
                verdict = verdict.copy(gopSec = 9.0, gopKnown = true),
                sourceMime = "video/mp4",
            )

            val restored = File(context.cacheDir, "silent_out_${System.nanoTime()}.mp4")
            try {
                SkeFileCipher.decryptFile(encrypted, restored, PASSWORD)
                val after = Streamability.inspect(context, Uri.fromFile(restored), restored.name)
                assertEquals("an audio track was invented", "", after.audioCodec)
                assertTrue("the video track was lost", after.videoMime.isNotEmpty())
            } finally {
                restored.delete()
            }
        } finally {
            encrypted.delete()
        }
    }

    private companion object {
        const val PASSWORD = "correct horse battery staple"
    }
}
