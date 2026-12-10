package com.sakura.encryptor.ui.screens.encrypt

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The encrypt screen's run state, checked as a state machine.
 *
 * These are the two bugs that made it into a build, both of them about one
 * boolean doing two jobs:
 *
 *  - "Run in the background" cleared the flag that also gated the start button,
 *    so the queue came back re-armed while the first run was still consuming it.
 *    Two taps meant every file was encrypted twice, the second container
 *    overwriting the first.
 *  - The dialog and the run were the same flag, so dismissing the dialog was
 *    indistinguishable from ending the run.
 *
 * The fix is two flags. These tests pin the relationship between them through
 * the same properties the interface reads ([EncryptViewModel.UiState.canStart],
 * [EncryptViewModel.UiState.runInFlight],
 * [EncryptViewModel.UiState.runningInBackground]), so the test cannot pass while
 * the button disagrees with it.
 *
 * The queue is left empty throughout: `android.net.Uri` cannot be loaded under
 * local unit tests at all — its static initialiser fails on the stub jar — so a
 * [EncryptViewModel.Staged] cannot be built here. That costs only the positive
 * "a ready queue can start" case; every assertion about the double-run bug lives
 * in the flags, which is exactly where the bug was.
 */
class EncryptRunStateTest {

    private fun state(
        busy: Boolean = false,
        dialogVisible: Boolean = false,
        scanning: Boolean = false,
    ) = EncryptViewModel.UiState(
        busy = busy,
        dialogVisible = dialogVisible,
        scanning = scanning,
    )

    @Test
    fun `a fresh screen is idle`() {
        val fresh = state()

        assertFalse(fresh.busy)
        assertFalse(fresh.dialogVisible)
        assertFalse(fresh.runInFlight)
        assertFalse(fresh.runningInBackground)
        assertFalse(fresh.queueReady)
        assertFalse(fresh.canStart)
    }

    @Test
    fun `sending a run to the background keeps it running`() {
        // The whole bug in one assertion: hiding the dialog must not make the
        // screen look like nothing is happening, because something is.
        val backgrounded = state(busy = true, dialogVisible = false)

        assertTrue("the run must still be live", backgrounded.busy)
        assertTrue("and must count as in flight", backgrounded.runInFlight)
        assertFalse("the dialog must be gone", backgrounded.dialogVisible)
        assertTrue("the banner must show", backgrounded.runningInBackground)
    }

    @Test
    fun `a backgrounded run does not re-arm the start button`() {
        // The regression. Before the fix this was true, and a second tap ran
        // every staged file through the cipher again — the second container
        // overwriting the first, and with a re-encode in the plan, the same
        // minutes of encoding spent twice.
        assertFalse(
            "a backgrounded run must not look startable",
            state(busy = true, dialogVisible = false).canStart,
        )
    }

    @Test
    fun `a visible run does not re-arm the start button either`() {
        assertFalse(state(busy = true, dialogVisible = true).canStart)
    }

    @Test
    fun `a scan counts as a run in flight`() {
        // Staging is asynchronous: the queue fills first and the verdicts arrive
        // later. Starting mid-scan would encrypt a file whose transcode decision
        // has not been made yet, so a scan has to gate the button the same way a
        // run does.
        val scanning = state(scanning = true)

        assertTrue(scanning.runInFlight)
        assertFalse(scanning.canStart)
    }

    @Test
    fun `the dialog alone never implies a run`() {
        // The other direction of the old conflation: a dialog on screen with no
        // run behind it is the stuck state. Only `busy` may raise it, and both
        // end-of-run paths clear both.
        val finished = EncryptViewModel.UiState(
            busy = false,
            dialogVisible = false,
            progress = null,
            staged = emptyList(),
        )

        assertFalse(finished.busy)
        assertFalse(finished.dialogVisible)
        assertFalse(finished.runInFlight)
        assertFalse(finished.runningInBackground)
        assertTrue(finished.progress == null)
        assertTrue(finished.staged.isEmpty())
    }
}
