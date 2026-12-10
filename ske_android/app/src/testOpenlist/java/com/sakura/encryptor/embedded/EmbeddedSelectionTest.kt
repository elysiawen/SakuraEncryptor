package com.sakura.encryptor.embedded

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Who owns the selection when the built-in server is switched on.
 *
 * The switch is about the server, not about the backend the app browses, so a
 * cloud profile that is still stored keeps the selection on a restart. Only an
 * explicit switch, an empty selection or a row that is gone hands it over.
 */
class EmbeddedSelectionTest {

    private val localId = 7L
    private val cloudId = 12L

    @Test
    fun `switching the server on takes the selection over`() {
        assertTrue(
            shouldTakeOverSelection(
                isRestore = false,
                activeId = cloudId,
                localId = localId,
                activeRowExists = true,
            ),
        )
    }

    @Test
    fun `a stored cloud profile keeps the selection on a restart`() {
        assertFalse(
            shouldTakeOverSelection(
                isRestore = true,
                activeId = cloudId,
                localId = localId,
                activeRowExists = true,
            ),
        )
    }

    @Test
    fun `the built-in profile keeps the selection on a restart`() {
        assertTrue(
            shouldTakeOverSelection(
                isRestore = true,
                activeId = localId,
                localId = localId,
                activeRowExists = true,
            ),
        )
    }

    @Test
    fun `an empty selection is taken over on a restart`() {
        assertTrue(
            shouldTakeOverSelection(
                isRestore = true,
                activeId = null,
                localId = localId,
                activeRowExists = false,
            ),
        )
    }

    @Test
    fun `a selection whose row is gone is taken over on a restart`() {
        assertTrue(
            shouldTakeOverSelection(
                isRestore = true,
                activeId = cloudId,
                localId = localId,
                activeRowExists = false,
            ),
        )
    }
}
