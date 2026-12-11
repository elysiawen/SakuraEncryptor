package com.sakura.encryptor.ui.components

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner

/**
 * Keeps the status bar and the navigation bar out of the way while this
 * composable is on screen, and puts them back when it leaves.
 *
 * The navigation bar is the one that matters most here: with gesture
 * navigation it draws a handle over the bottom of the screen, and a handle
 * floating on top of a video is a bar that never goes away.
 *
 * Bars are hidden with [WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE]
 * rather than outright: swiping in from an edge brings them back for a moment,
 * so the user is never locked out of the system gesture or the clock.
 *
 * The activity is not recreated for this, so the change has to be undone by
 * hand — an immersive window that outlived the player would leave every other
 * screen without its bars.
 */
@Composable
fun ImmersiveFullscreen() {
    val context = LocalContext.current
    val window = remember(context) { context.hostActivity()?.window }
    val lifecycleOwner = LocalLifecycleOwner.current

    DisposableEffect(window, lifecycleOwner) {
        if (window == null) return@DisposableEffect onDispose { }

        val controller = WindowCompat.getInsetsController(window, window.decorView)
        val previousBehavior = controller.systemBarsBehavior
        controller.systemBarsBehavior =
            WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE

        val hideBars = { controller.hide(WindowInsetsCompat.Type.systemBars()) }
        hideBars()

        // A call, the home screen or a system dialog can bring the bars back
        // while this screen is merely paused; the video still owns the display
        // when it returns, so take it again.
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) hideBars()
        }
        lifecycleOwner.lifecycle.addObserver(observer)

        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            controller.show(WindowInsetsCompat.Type.systemBars())
            controller.systemBarsBehavior = previousBehavior
        }
    }
}

/** Walk the context chain to find the hosting [Activity]. */
private fun Context.hostActivity(): Activity? {
    var current: Context = this
    while (current is ContextWrapper) {
        if (current is Activity) return current
        current = current.baseContext
    }
    return null
}
