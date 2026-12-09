package com.sakura.encryptor.core.alist

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** AList REST envelope: `{ code, message, data }`. */
@Serializable
data class AListEnvelope<T>(
    val code: Int,
    val message: String? = null,
    val data: T? = null,
)

@Serializable
data class LoginRequest(
    val username: String,
    val password: String,
    // Sent only when the account uses TOTP; null keeps the field out of the body.
    @SerialName("otp_code") val otpCode: String? = null,
)

@Serializable
data class LoginData(val token: String)

@Serializable
data class UserInfo(
    @SerialName("base_path") val basePath: String? = null,
    val permissions: List<Permission>? = null,
)

@Serializable
data class Permission(
    val path: String? = null,
    val permission: Int? = null,
)

@Serializable
data class ListRequest(
    val path: String,
    val page: Int = 1,
    /** AList defaults this to 200 and clamps it at 500; -1 means "everything". */
    @SerialName("per_page") val perPage: Int = 0,
    val refresh: Boolean = false,
)

@Serializable
data class ListData(
    val content: List<FileEntry>? = null,
    val total: Long? = null,
    val provider: String? = null,
    @SerialName("has_more") val hasMore: Boolean? = null,
)

/** One entry returned by `/api/fs/list`. */
@Serializable
data class FileEntry(
    val name: String,
    val size: Long = 0,
    @SerialName("is_dir") val isDir: Boolean = false,
    val modified: String? = null,
    val sign: String? = null,
    val thumb: String? = null,
    val type: Int? = null,
)

@Serializable
data class GetRequest(val path: String)

@Serializable
data class GetData(
    val name: String? = null,
    val size: Long = 0,
    @SerialName("is_dir") val isDir: Boolean = false,
    @SerialName("raw_url") val rawUrl: String? = null,
    val sign: String? = null,
)

@Serializable
data class MkdirRequest(val path: String)

@Serializable
data class RenameRequest(val path: String, val name: String)

@Serializable
data class RemoveRequest(val dir: String, val names: List<String>)

/**
 * `fs/move`: a source folder, a destination folder, and the stored leaves that
 * move between them. The names are the encrypted tokens from the listing; a
 * move never re-encodes them.
 */
@Serializable
data class MoveRequest(
    @SerialName("src_dir") val srcDir: String,
    @SerialName("dst_dir") val dstDir: String,
    val names: List<String>,
)

/** `fs/copy`: the same shape as [MoveRequest], used to emulate a move. */
@Serializable
data class CopyRequest(
    @SerialName("src_dir") val srcDir: String,
    @SerialName("dst_dir") val dstDir: String,
    val names: List<String>,
)

/**
 * One entry of `/api/task/upload/info`.
 *
 * [progress] is the server's own write towards the storage backend, not the
 * bytes we sent: with `As-Task` the request returns as soon as the body has
 * arrived, and the file only lands in the cloud when this reaches 100.
 */
@Serializable
data class UploadTaskInfo(
    val id: String = "",
    val name: String? = null,
    val state: String? = null,
    val progress: Double = 0.0,
    val error: String? = null,
)

/** A cloud entry with its encrypted name already decrypted for display. */
data class DecryptedEntry(
    val raw: FileEntry,
    /** Plain name when the token could be decrypted, otherwise the raw token. */
    val displayName: String,
    val nameDecrypted: Boolean,
) {
    val isDir: Boolean get() = raw.isDir
    val size: Long get() = raw.size
    val isSke: Boolean get() = !raw.isDir && raw.name.endsWith(".ske", ignoreCase = true)

    /**
     * Storage-generated preview url (AList `thumb`), or null when there is none.
     *
     * A container is excluded on purpose: the server only sees ciphertext, so its
     * preview has to come from the encrypted envelope instead.
     */
    val remoteThumb: String? get() = if (isDir || isSke) null else raw.thumb
}
