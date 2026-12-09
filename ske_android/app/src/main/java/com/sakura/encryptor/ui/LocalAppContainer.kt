package com.sakura.encryptor.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelStoreOwner
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.sakura.encryptor.AppContainer

/** Provides the app-wide dependency container to the composition tree. */
val LocalAppContainer = staticCompositionLocalOf<AppContainer> {
    error("AppContainer was not provided. Wrap the UI in CompositionLocalProvider.")
}

/** Convenience accessor for the container from any composable. */
@Composable
fun appContainer(): AppContainer = LocalAppContainer.current

/**
 * Builds a [ViewModel] wired to the container without a DI framework.
 *
 * ```kotlin
 * val vm = rememberAppViewModel { BrowseViewModel(it.remoteRepository) }
 * ```
 *
 * The default owner is the **activity**, not the current navigation entry.
 * Scoping to the entry ties the view model to that entry's lifetime, so pushing
 * the player and popping back destroys it: the listing, the scroll position, and
 * the folder's contents all go, and the directory reloads from scratch on every
 * return. The listing is app state, not screen state — it should outlive a
 * detail screen opened on top of it.
 *
 * Pass an explicit [key] when one screen needs more than one instance.
 */
@Composable
inline fun <reified VM : ViewModel> rememberAppViewModel(
    key: String? = null,
    crossinline create: (AppContainer) -> VM,
): VM {
    val container = LocalAppContainer.current
    // The activity as owner: `LocalViewModelStoreOwner` resolves to the
    // NavBackStackEntry inside a destination, which is the scope being avoided.
    val contextOwner = LocalContext.current as? ViewModelStoreOwner
    if (contextOwner != null) {
        return viewModel(
            viewModelStoreOwner = contextOwner,
            key = key,
            factory = viewModelFactory { initializer { create(container) } },
        )
    }
    return viewModel(
        key = key,
        factory = viewModelFactory { initializer { create(container) } },
    )
}

