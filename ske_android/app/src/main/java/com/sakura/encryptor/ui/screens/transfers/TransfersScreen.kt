package com.sakura.encryptor.ui.screens.transfers

import com.sakura.encryptor.R
import com.sakura.encryptor.ui.i18n.t

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.CloudUpload
import androidx.compose.material.icons.rounded.DeleteSweep
import androidx.compose.material.icons.rounded.DownloadDone
import androidx.compose.material.icons.rounded.Downloading
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.Movie
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.Pause
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.Replay
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material.icons.rounded.SwapVert
import androidx.compose.material.icons.rounded.UploadFile
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import com.sakura.encryptor.core.download.DownloadManager
import com.sakura.encryptor.core.upload.UploadManager
import com.sakura.encryptor.core.upload.UploadPhase
import com.sakura.encryptor.core.upload.UploadStatus
import com.sakura.encryptor.core.upload.UploadTask
import com.sakura.encryptor.data.db.DownloadStatus
import com.sakura.encryptor.data.db.DownloadTaskEntity
import com.sakura.encryptor.ui.components.SakuraTopBar
import com.sakura.encryptor.ui.components.StateMessage
import com.sakura.encryptor.ui.rememberAppViewModel
import com.sakura.encryptor.ui.util.formatBytes
import com.sakura.encryptor.ui.util.formatPercent
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

class TransfersViewModel(
    private val downloadManager: DownloadManager,
    private val uploadManager: UploadManager,
) : ViewModel() {

    val downloads: StateFlow<List<DownloadTaskEntity>> = downloadManager.observeTasks()
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), emptyList())

    val uploads: StateFlow<List<UploadTask>> = uploadManager.tasks

    fun pauseDownload(id: String) = downloadManager.pause(id)

    fun resumeDownload(id: String) = downloadManager.start(id)

    fun retryDownload(id: String) = downloadManager.retry(id)

    fun cancelDownload(id: String) = downloadManager.cancel(id)

    fun deleteDownload(id: String) = downloadManager.delete(id)

    fun cancelUpload(id: String) = uploadManager.cancel(id)

    fun deleteUpload(id: String) = uploadManager.delete(id)

    /** The user sees one finished group, so clearing it empties both queues. */
    fun clearFinished() {
        uploadManager.clearFinished()
        viewModelScope.launch { downloadManager.clearFinished() }
    }
}

private enum class TransferTab(val icon: ImageVector) {
    UPLOAD(Icons.Rounded.UploadFile),
    DOWNLOAD(Icons.Rounded.Downloading),
    FINISHED(Icons.Rounded.CheckCircle);

    /** Tab labels are looked up per read so they follow the interface language. */
    val title: String
        get() = when (this) {
            UPLOAD -> t(R.string.browse_upload)
            DOWNLOAD -> t(R.string.browse_download)
            FINISHED -> t(R.string.player_done)
        }

    val empty: String
        get() = when (this) {
            UPLOAD -> t(R.string.transfers_uploads_progress)
            DOWNLOAD -> t(R.string.transfers_downloads_progress)
            FINISHED -> t(R.string.transfers_finished_tasks_yet)
        }
}

/** One row of the merged finished list; both queues look the same there. */
private sealed interface FinishedEntry {
    val endedAt: Long

    data class Upload(val task: UploadTask) : FinishedEntry {
        override val endedAt: Long
            get() = task.finishedAt.takeIf { it > 0 } ?: task.startedAt
    }

    data class Download(val task: DownloadTaskEntity) : FinishedEntry {
        override val endedAt: Long get() = task.createdAt
    }
}

/** Badge colours and label for one row, derived from its state. */
private data class Tone(
    val container: Color,
    val content: Color,
    val label: String,
)

@Composable
fun TransfersScreen(onOpenDrawer: () -> Unit) {
    val viewModel = rememberAppViewModel {
        TransfersViewModel(it.downloadManager, it.uploadManager)
    }
    val downloads by viewModel.downloads.collectAsStateWithLifecycle()
    val uploads by viewModel.uploads.collectAsStateWithLifecycle()

    var cancelTarget by remember { mutableStateOf<DownloadTaskEntity?>(null) }
    var selectedTab by remember { mutableStateOf<TransferTab?>(null) }

    val activeUploads = uploads.filter {
        it.status == UploadStatus.QUEUED || it.status == UploadStatus.RUNNING
    }
    val activeDownloads = downloads.filter { downloadStatus(it) in ACTIVE_DOWNLOAD_STATUSES }
    val finished = buildList<FinishedEntry> {
        uploads.filter {
            it.status == UploadStatus.DONE ||
                it.status == UploadStatus.FAILED ||
                it.status == UploadStatus.CANCELLED
        }.forEach { add(FinishedEntry.Upload(it)) }
        downloads.filter { downloadStatus(it) in FINISHED_DOWNLOAD_STATUSES }
            .forEach { add(FinishedEntry.Download(it)) }
    }.sortedByDescending { it.endedAt }

    val defaultTab = when {
        activeUploads.isNotEmpty() -> TransferTab.UPLOAD
        activeDownloads.isNotEmpty() -> TransferTab.DOWNLOAD
        else -> TransferTab.FINISHED
    }
    val tab = selectedTab ?: defaultTab
    val counts = mapOf(
        TransferTab.UPLOAD to activeUploads.size,
        TransferTab.DOWNLOAD to activeDownloads.size,
        TransferTab.FINISHED to finished.size,
    )

    val activeCount = activeUploads.size + activeDownloads.size
    val isEmpty = uploads.isEmpty() && downloads.isEmpty()

    Column(
        modifier = Modifier
            .fillMaxSize()
            .statusBarsPadding(),
    ) {
        SakuraTopBar(
            title = t(R.string.app_transfers),
            subtitle = when {
                isEmpty -> t(R.string.transfers_tasks)
                activeCount == 0 -> t(R.string.transfers_active_tasks)
                else -> t(R.string.transfers_progress, activeCount)
            },
            onMenu = onOpenDrawer,
            actions = {
                if (finished.isNotEmpty()) {
                    IconButton(onClick = viewModel::clearFinished) {
                        Icon(Icons.Rounded.DeleteSweep, contentDescription = t(R.string.transfers_clear_finished))
                    }
                }
            },
        )

        if (isEmpty) {
            StateMessage(
                icon = Icons.Rounded.SwapVert,
                title = t(R.string.transfers_transfers),
                message = t(R.string.transfers_upload_files_cloud_folder_download_encrypted),
            )
            return@Column
        }

        TransferTabs(
            selected = tab,
            counts = counts,
            onSelect = { selectedTab = it },
        )

        val tabEmpty = when (tab) {
            TransferTab.UPLOAD -> activeUploads.isEmpty()
            TransferTab.DOWNLOAD -> activeDownloads.isEmpty()
            TransferTab.FINISHED -> finished.isEmpty()
        }

        if (tabEmpty) {
            TabEmpty(tab)
            return@Column
        }

        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 10.dp, bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            when (tab) {
                TransferTab.UPLOAD -> items(items = activeUploads, key = { "u_${it.id}" }) { task ->
                    UploadCard(
                        task = task,
                        onCancel = { viewModel.cancelUpload(task.id) },
                        onDelete = { viewModel.deleteUpload(task.id) },
                    )
                }

                TransferTab.DOWNLOAD -> items(items = activeDownloads, key = { "d_${it.id}" }) { task ->
                    DownloadCard(
                        task = task,
                        onPause = { viewModel.pauseDownload(task.id) },
                        onResume = { viewModel.resumeDownload(task.id) },
                        onRetry = { viewModel.retryDownload(task.id) },
                        onCancel = { cancelTarget = task },
                        onDelete = { viewModel.deleteDownload(task.id) },
                    )
                }

                TransferTab.FINISHED -> items(
                    items = finished,
                    key = {
                        when (it) {
                            is FinishedEntry.Upload -> "u_${it.task.id}"
                            is FinishedEntry.Download -> "d_${it.task.id}"
                        }
                    },
                ) { entry ->
                    when (entry) {
                        is FinishedEntry.Upload -> UploadCard(
                            task = entry.task,
                            onCancel = {},
                            onDelete = { viewModel.deleteUpload(entry.task.id) },
                        )

                        is FinishedEntry.Download -> DownloadCard(
                            task = entry.task,
                            onPause = { viewModel.pauseDownload(entry.task.id) },
                            onResume = { viewModel.resumeDownload(entry.task.id) },
                            onRetry = { viewModel.retryDownload(entry.task.id) },
                            onCancel = { cancelTarget = entry.task },
                            onDelete = { viewModel.deleteDownload(entry.task.id) },
                        )
                    }
                }
            }
        }
    }

    cancelTarget?.let { task ->
        AlertDialog(
            onDismissRequest = { cancelTarget = null },
            title = { Text(t(R.string.transfers_cancel_download2)) },
            text = {
                Text(
                    t(R.string.transfers_cancels_discards_downloaded_part_n, task.displayName) +
                        t(R.string.transfers_continue_later_use_pause_instead)
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    viewModel.cancelDownload(task.id)
                    cancelTarget = null
                }) { Text(t(R.string.transfers_cancel_download)) }
            },
            dismissButton = {
                TextButton(onClick = { cancelTarget = null }) { Text(t(R.string.transfers_resume_download)) }
            },
        )
    }
}

/** Pill selector: the three queues side by side, count kept inside the pill. */
@Composable
private fun TransferTabs(
    selected: TransferTab,
    counts: Map<TransferTab, Int>,
    onSelect: (TransferTab) -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        TransferTab.entries.forEach { item ->
            val on = item == selected
            val container = if (on) {
                MaterialTheme.colorScheme.primaryContainer
            } else {
                MaterialTheme.colorScheme.surfaceVariant
            }
            val content = if (on) {
                MaterialTheme.colorScheme.onPrimaryContainer
            } else {
                MaterialTheme.colorScheme.onSurfaceVariant
            }
            Surface(
                shape = CircleShape,
                color = container,
                contentColor = content,
                modifier = Modifier
                    .weight(1f)
                    .clip(CircleShape)
                    .clickable { onSelect(item) },
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 9.dp),
                    horizontalArrangement = Arrangement.Center,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(item.icon, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(5.dp))
                    Text(
                        text = item.title,
                        style = MaterialTheme.typography.labelLarge,
                        maxLines = 1,
                    )
                    val count = counts[item] ?: 0
                    if (count > 0) {
                        Spacer(Modifier.width(5.dp))
                        Surface(
                            shape = CircleShape,
                            color = if (on) {
                                MaterialTheme.colorScheme.primary.copy(alpha = 0.18f)
                            } else {
                                MaterialTheme.colorScheme.surface
                            },
                            contentColor = content,
                        ) {
                            Text(
                                text = count.toString(),
                                style = MaterialTheme.typography.labelSmall,
                                modifier = Modifier.padding(horizontal = 5.dp, vertical = 1.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

/** Empty list inside an otherwise active page. */
@Composable
private fun TabEmpty(tab: TransferTab) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(top = 56.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Surface(
            shape = CircleShape,
            color = MaterialTheme.colorScheme.surfaceVariant,
            modifier = Modifier.size(64.dp),
        ) {
            Box(contentAlignment = Alignment.Center) {
                Icon(
                    imageVector = tab.icon,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(28.dp),
                )
            }
        }
        Spacer(Modifier.height(14.dp))
        Text(
            text = tab.empty,
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun UploadCard(
    task: UploadTask,
    onCancel: () -> Unit,
    onDelete: () -> Unit,
) {
    val active = task.status == UploadStatus.QUEUED || task.status == UploadStatus.RUNNING
    val uploadTotal = uploadTotalOf(task)
    val sentFraction = fractionOf(task.sentBytes, uploadTotal)
    val storedFraction = fractionOf(task.storedBytes ?: 0L, uploadTotal)
    val storedKnown = task.storedBytes != null
    val encryptFraction = task.encryptRatio.coerceIn(0f, 1f)
    val tone = when (task.status) {
        UploadStatus.QUEUED -> Tone(
            MaterialTheme.colorScheme.surfaceVariant,
            MaterialTheme.colorScheme.onSurfaceVariant,
            t(R.string.transfers_queued),
        )

        UploadStatus.RUNNING -> Tone(
            MaterialTheme.colorScheme.secondaryContainer,
            MaterialTheme.colorScheme.onSecondaryContainer,
            when (task.phase) {
                UploadPhase.TRANSCODING ->
                    "${t(R.string.transfers_transcoding)} ${formatPercent(encryptFraction)}"

                UploadPhase.ENCRYPTING ->
                    "${t(R.string.transfers_encrypting)} ${formatPercent(encryptFraction)}"

                UploadPhase.UPLOADING ->
                    "${t(R.string.transfers_uploading)} ${formatPercent(sentFraction)}"

                // The second half of the upload: the server has every byte and
                // is still writing them to the cloud. Without its own figure
                // this says so instead of showing a percentage nobody has.
                UploadPhase.STORING -> if (storedKnown) {
                    "${t(R.string.transfers_storing_cloud)} ${formatPercent(storedFraction)}"
                } else {
                    t(R.string.transfers_storing_cloud)
                }
            },
        )

        UploadStatus.DONE -> Tone(
            MaterialTheme.colorScheme.primaryContainer,
            MaterialTheme.colorScheme.onPrimaryContainer,
            t(R.string.transfers_uploaded),
        )

        UploadStatus.FAILED -> Tone(
            MaterialTheme.colorScheme.errorContainer,
            MaterialTheme.colorScheme.onErrorContainer,
            t(R.string.transfers_failed),
        )

        UploadStatus.CANCELLED -> Tone(
            MaterialTheme.colorScheme.surfaceVariant,
            MaterialTheme.colorScheme.onSurfaceVariant,
            t(R.string.transfers_cancelled),
        )
    }

    TransferCard(onDelete = onDelete) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            TransferIcon(
                icon = when {
                    task.status == UploadStatus.DONE -> Icons.Rounded.CheckCircle
                    task.status == UploadStatus.FAILED -> Icons.Rounded.ErrorOutline
                    task.status == UploadStatus.CANCELLED -> Icons.Rounded.Close
                    task.status == UploadStatus.QUEUED -> Icons.Rounded.Schedule
                    task.phase == UploadPhase.ENCRYPTING -> Icons.Rounded.Lock
                    // The re-encode is the local half of the job too, so it
                    // shares the icon rather than looking like a transfer.
                    task.phase == UploadPhase.TRANSCODING -> Icons.Rounded.Movie
                    else -> Icons.Rounded.CloudUpload
                },
                container = tone.container,
                content = tone.content,
            )
            Spacer(Modifier.width(12.dp))
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = task.displayName,
                    style = MaterialTheme.typography.bodyLarge,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Spacer(Modifier.height(3.dp))
                Text(
                    text = uploadDetail(task),
                    style = MaterialTheme.typography.bodySmall,
                    color = if (task.status == UploadStatus.FAILED) {
                        MaterialTheme.colorScheme.error
                    } else {
                        MaterialTheme.colorScheme.onSurfaceVariant
                    },
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Spacer(Modifier.width(10.dp))
            StatusBadge(tone)
        }

        if (active && uploadTotal > 0) {
            Spacer(Modifier.height(10.dp))
            // Both local phases drive the same bar: the encoder and the cipher
            // each report their own 0..1, and neither has sent a byte yet.
            if (task.phase == UploadPhase.ENCRYPTING || task.phase == UploadPhase.TRANSCODING) {
                TransferProgress(
                    sentFraction = encryptFraction,
                    storedFraction = null,
                    sweeping = false,
                )
            } else {
                TransferProgress(
                    sentFraction = sentFraction,
                    storedFraction = storedFraction,
                    // Delivered, but the server has not said how far its own
                    // write got: sweep instead of faking a percentage.
                    sweeping = task.phase == UploadPhase.STORING && !storedKnown,
                )
            }
        }

        if (active) {
            RowActions {
                TextButton(onClick = onCancel) { Text(t(R.string.security_cancel)) }
            }
        }
    }
}

@Composable
private fun DownloadCard(
    task: DownloadTaskEntity,
    onPause: () -> Unit,
    onResume: () -> Unit,
    onRetry: () -> Unit,
    onCancel: () -> Unit,
    onDelete: () -> Unit,
) {
    val status = downloadStatus(task)
    val fraction = if (task.totalBytes > 0) {
        (task.downloadedBytes.toFloat() / task.totalBytes).coerceIn(0f, 1f)
    } else {
        0f
    }
    val percent = (fraction * 100).toInt()
    val tone = when (status) {
        DownloadStatus.PENDING -> Tone(
            MaterialTheme.colorScheme.surfaceVariant,
            MaterialTheme.colorScheme.onSurfaceVariant,
            t(R.string.transfers_queued),
        )

        DownloadStatus.RUNNING -> Tone(
            MaterialTheme.colorScheme.secondaryContainer,
            MaterialTheme.colorScheme.onSecondaryContainer,
            if (task.totalBytes > 0) "$percent%" else t(R.string.transfers_downloading),
        )

        DownloadStatus.PAUSED -> Tone(
            MaterialTheme.colorScheme.surfaceVariant,
            MaterialTheme.colorScheme.onSurfaceVariant,
            t(R.string.transfers_paused),
        )

        DownloadStatus.DONE -> Tone(
            MaterialTheme.colorScheme.primaryContainer,
            MaterialTheme.colorScheme.onPrimaryContainer,
            t(R.string.transfers_downloaded),
        )

        DownloadStatus.FAILED -> Tone(
            MaterialTheme.colorScheme.errorContainer,
            MaterialTheme.colorScheme.onErrorContainer,
            t(R.string.transfers_failed),
        )

        DownloadStatus.CANCELLED -> Tone(
            MaterialTheme.colorScheme.surfaceVariant,
            MaterialTheme.colorScheme.onSurfaceVariant,
            t(R.string.transfers_cancelled),
        )
    }

    TransferCard(onDelete = onDelete) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            TransferIcon(
                icon = when (status) {
                    DownloadStatus.DONE -> Icons.Rounded.DownloadDone
                    DownloadStatus.FAILED -> Icons.Rounded.ErrorOutline
                    DownloadStatus.PAUSED -> Icons.Rounded.Pause
                    DownloadStatus.CANCELLED -> Icons.Rounded.Close
                    else -> Icons.Rounded.Downloading
                },
                container = tone.container,
                content = tone.content,
            )
            Spacer(Modifier.width(12.dp))
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = task.displayName,
                    style = MaterialTheme.typography.bodyLarge,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Spacer(Modifier.height(3.dp))
                Text(
                    text = downloadDetail(task, status),
                    style = MaterialTheme.typography.bodySmall,
                    color = if (status == DownloadStatus.FAILED) {
                        MaterialTheme.colorScheme.error
                    } else {
                        MaterialTheme.colorScheme.onSurfaceVariant
                    },
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Spacer(Modifier.width(10.dp))
            StatusBadge(tone)
        }

        if ((status == DownloadStatus.RUNNING || status == DownloadStatus.PAUSED) &&
            task.totalBytes > 0
        ) {
            Spacer(Modifier.height(10.dp))
            TransferProgress(fraction)
        }

        if (status != DownloadStatus.DONE) {
            RowActions {
                when (status) {
                    DownloadStatus.RUNNING -> TextButton(onClick = onPause) { Text(t(R.string.components_pause)) }
                    DownloadStatus.PAUSED -> TextButton(onClick = onResume) { Text(t(R.string.transfers_continue)) }
                    DownloadStatus.FAILED, DownloadStatus.CANCELLED ->
                        TextButton(onClick = onRetry) { Text(t(R.string.components_retry)) }

                    DownloadStatus.DONE, DownloadStatus.PENDING -> Unit
                }
                TextButton(onClick = onCancel) { Text(t(R.string.security_cancel)) }
            }
        }
    }
}

/** Outlined card that holds one task; long-press deletes a finished row. */
@Composable
private fun TransferCard(
    onDelete: () -> Unit,
    content: @Composable ColumnScope.() -> Unit,
) {
    val shape = MaterialTheme.shapes.large
    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .combinedClickable(onClick = {}, onLongClick = onDelete),
        shape = shape,
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
            content = content,
        )
    }
}

@Composable
private fun TransferIcon(
    icon: ImageVector,
    container: Color,
    content: Color,
) {
    Surface(
        shape = MaterialTheme.shapes.medium,
        color = container,
        contentColor = content,
        modifier = Modifier.size(42.dp),
    ) {
        Box(contentAlignment = Alignment.Center) {
            Icon(imageVector = icon, contentDescription = null, modifier = Modifier.size(21.dp))
        }
    }
}

@Composable
private fun StatusBadge(tone: Tone) {
    Surface(
        shape = CircleShape,
        color = tone.container,
        contentColor = tone.content,
    ) {
        Text(
            text = tone.label,
            style = MaterialTheme.typography.labelSmall,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
            maxLines = 1,
        )
    }
}

@Composable
private fun TransferProgress(fraction: Float) {
    TransferProgress(sentFraction = fraction, storedFraction = null, sweeping = false)
}

/**
 * Two-layer upload bar.
 *
 * [sentFraction] is what the server has taken delivery of (light); the solid
 * layer on top is [storedFraction], what it has written through to the storage
 * backend. They differ because AList relays the body to the driver, so the
 * transfer finishing says nothing about the file being in the cloud yet.
 *
 * [sweeping] is the honest answer to "the server does not report that number":
 * a highlight runs across the delivered part instead of a percentage nobody has.
 */
@Composable
private fun TransferProgress(
    sentFraction: Float,
    storedFraction: Float?,
    sweeping: Boolean,
) {
    val deliveredColor = MaterialTheme.colorScheme.primary.copy(alpha = 0.35f)
    val storedColor = MaterialTheme.colorScheme.primary
    BoxWithConstraints(
        modifier = Modifier
            .fillMaxWidth()
            .height(5.dp)
            .clip(CircleShape)
            .background(MaterialTheme.colorScheme.surfaceVariant),
    ) {
        Box(
            Modifier
                .fillMaxHeight()
                .fillMaxWidth(sentFraction.coerceIn(0f, 1f))
                .background(deliveredColor),
        )
        if (storedFraction != null && storedFraction > 0f) {
            Box(
                Modifier
                    .fillMaxHeight()
                    .fillMaxWidth(storedFraction.coerceIn(0f, 1f))
                    .background(storedColor),
            )
        }
        if (sweeping && sentFraction > 0f) {
            val barWidth = maxWidth
            val transition = rememberInfiniteTransition(label = "storing")
            val shift by transition.animateFloat(
                initialValue = -1f,
                targetValue = 2f,
                animationSpec = infiniteRepeatable(
                    animation = tween(durationMillis = 1400, easing = LinearEasing),
                    repeatMode = RepeatMode.Restart,
                ),
                label = "storingSweep",
            )
            Box(
                Modifier
                    .fillMaxHeight()
                    .fillMaxWidth(0.35f)
                    .offset(x = barWidth * shift)
                    .background(
                        Brush.horizontalGradient(
                            listOf(Color.Transparent, storedColor.copy(alpha = 0.6f), Color.Transparent),
                        ),
                    ),
            )
        }
    }
}

@Composable
private fun RowActions(content: @Composable RowScope.() -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.End,
        verticalAlignment = Alignment.CenterVertically,
        content = content,
    )
}

/** What actually goes on the wire: the container, not the source document. */
private fun uploadTotalOf(task: UploadTask): Long =
    if (task.uploadBytes > 0) task.uploadBytes else task.totalBytes

private fun fractionOf(value: Long, total: Long): Float =
    if (total > 0) (value.toFloat() / total).coerceIn(0f, 1f) else 0f

private fun uploadDetail(task: UploadTask): String {
    val total = uploadTotalOf(task)
    return when (task.status) {
        UploadStatus.QUEUED -> t(R.string.transfers_waiting_start)
        UploadStatus.RUNNING -> when (task.phase) {
            UploadPhase.TRANSCODING -> t(R.string.transfers_transcoding_device)
            UploadPhase.ENCRYPTING -> t(R.string.transfers_encrypting_device)
            UploadPhase.UPLOADING ->
                "${formatBytes(task.sentBytes)} / ${formatBytes(total)}"

            UploadPhase.STORING -> {
                val stored = task.storedBytes
                if (stored == null) {
                    t(R.string.transfers_waiting_cloud_write)
                } else {
                    "${formatBytes(task.sentBytes)} / ${formatBytes(total)} · " +
                        "${t(R.string.transfers_storing_cloud)} " +
                        formatPercent(fractionOf(stored, total))
                }
            }
        }

        UploadStatus.DONE -> t(R.string.transfers_saved, task.dir)
        UploadStatus.FAILED -> task.error ?: t(R.string.upload_upload_failed)
        UploadStatus.CANCELLED -> t(R.string.transfers_cancelled)
    }
}

private fun downloadDetail(task: DownloadTaskEntity, status: DownloadStatus): String = when (status) {
    DownloadStatus.PENDING -> t(R.string.transfers_waiting)
    DownloadStatus.RUNNING ->
        "${formatBytes(task.downloadedBytes)} / ${formatBytes(task.totalBytes)}"

    DownloadStatus.PAUSED ->
        t(R.string.transfers_paused2, formatBytes(task.downloadedBytes), formatBytes(task.totalBytes))

    DownloadStatus.DONE -> t(R.string.transfers_saved_device, formatBytes(task.totalBytes))
    DownloadStatus.FAILED -> task.error ?: t(R.string.transfers_download_failed)
    DownloadStatus.CANCELLED -> t(R.string.transfers_cancelled)
}

private val ACTIVE_DOWNLOAD_STATUSES = setOf(
    DownloadStatus.PENDING,
    DownloadStatus.RUNNING,
    DownloadStatus.PAUSED,
)

private val FINISHED_DOWNLOAD_STATUSES = setOf(
    DownloadStatus.DONE,
    DownloadStatus.FAILED,
    DownloadStatus.CANCELLED,
)

private fun downloadStatus(task: DownloadTaskEntity): DownloadStatus =
    runCatching { DownloadStatus.valueOf(task.status) }.getOrDefault(DownloadStatus.PENDING)
