package com.sakura.encryptor.core.media

/**
 * Media type for a file name, for display in the metadata panel.
 *
 * This is the *derived* value — what this device can tell from the name it
 * currently sees — and it is deliberately kept apart from the type the
 * container stores. When the name has been damaged the two disagree, and that
 * disagreement is the information worth showing.
 */
private val MIME_BY_EXT = mapOf(
    "mp4" to "video/mp4",
    "m4v" to "video/mp4",
    "mkv" to "video/x-matroska",
    "webm" to "video/webm",
    "mov" to "video/quicktime",
    "avi" to "video/x-msvideo",
    "ts" to "video/mp2t",
    "flv" to "video/x-flv",
    "wmv" to "video/x-ms-wmv",
    "mpg" to "video/mpeg",
    "mpeg" to "video/mpeg",
    "3gp" to "video/3gpp",
    "mp3" to "audio/mpeg",
    "flac" to "audio/flac",
    "m4a" to "audio/mp4",
    "aac" to "audio/aac",
    "wav" to "audio/wav",
    "ogg" to "audio/ogg",
    "opus" to "audio/ogg",
    "wma" to "audio/x-ms-wma",
    "jpg" to "image/jpeg",
    "jpeg" to "image/jpeg",
    "png" to "image/png",
    "gif" to "image/gif",
    "webp" to "image/webp",
    "bmp" to "image/bmp",
    "avif" to "image/avif",
    "heic" to "image/heif",
    "srt" to "application/x-subrip",
    "ass" to "text/x-ssa",
    "vtt" to "text/vtt",
    "txt" to "text/plain",
)

fun guessMimeFromName(name: String): String {
    val clean = name.substringBefore('?').substringBefore('#')
    val dot = clean.lastIndexOf('.')
    val ext = if (dot >= 0) clean.substring(dot + 1).lowercase() else ""
    return MIME_BY_EXT[ext] ?: "application/octet-stream"
}
