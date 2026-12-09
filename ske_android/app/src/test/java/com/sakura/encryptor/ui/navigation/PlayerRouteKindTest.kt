package com.sakura.encryptor.ui.navigation

import com.sakura.encryptor.core.player.MediaKind
import com.sakura.encryptor.core.player.MediaTypes
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * The player route has to carry the kind the caller already knows.
 *
 * A container whose name lost its extension still says what it holds, but the
 * player would otherwise re-derive "other" from the name and open the video
 * screen for a picture. These tests pin the decoding half — the encoding half
 * goes through `android.net.Uri`, which is a stub under JVM tests and would
 * report `null` for every value regardless of the code.
 */
class PlayerRouteKindTest {

    @Test
    fun `every kind decodes back`() {
        for (kind in MediaKind.entries) {
            assertEquals(kind, Routes.parseKind(kind.name))
        }
    }

    @Test
    fun `an omitted kind means the caller did not know`() {
        // The route's default is an empty string, which must read as "no
        // answer" so the screen falls back to the name.
        assertNull(Routes.parseKind(""))
        assertNull(Routes.parseKind(null))
        assertNull(Routes.parseKind("   "))
    }

    @Test
    fun `an unreadable kind is ignored rather than crashing`() {
        // Navigation must not throw because an argument was garbled.
        assertNull(Routes.parseKind("NOT_A_KIND"))
        assertNull(Routes.parseKind("video"))
    }

    @Test
    fun `a nameless container is routed by the kind it carries`() {
        // The whole point: the name cannot answer, the route can.
        assertEquals(MediaKind.OTHER, MediaTypes.kindOf("no-extension"))
        assertEquals(MediaKind.IMAGE, Routes.parseKind("IMAGE"))
        assertEquals(MediaKind.VIDEO, Routes.parseKind("VIDEO"))
    }

    @Test
    fun `OTHER is a real answer, not an absent one`() {
        // A container that stores a non-media type really is OTHER; the screen
        // must not mistake that for "no answer" and fall back to the name.
        assertEquals(MediaKind.OTHER, Routes.parseKind("OTHER"))
    }
}
