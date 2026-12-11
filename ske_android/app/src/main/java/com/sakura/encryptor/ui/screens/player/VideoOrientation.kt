package com.sakura.encryptor.ui.screens.player

/**
 * How much wider than tall a frame has to be before the screen turns for it.
 *
 * Slightly above 1 so a square or near-square clip stays portrait: it fits the
 * phone better that way, and turning the screen for it would gain nothing.
 */
internal const val LANDSCAPE_ASPECT_THRESHOLD = 1.15f

/**
 * Which way round a frame of [width] × [height] should be watched.
 *
 * `true` means landscape, `false` portrait, and `null` that the decoder has not
 * reported a size yet — there is nothing to judge then, and the screen is left
 * in the orientation it opened in rather than being turned on a guess.
 *
 * The size is the one the picture is actually drawn at, so a phone-shot clip
 * stored sideways with a rotation matrix still reads as portrait.
 */
internal fun landscapeForFrame(width: Int, height: Int): Boolean? {
    if (width <= 0 || height <= 0) return null
    return width >= height * LANDSCAPE_ASPECT_THRESHOLD
}
