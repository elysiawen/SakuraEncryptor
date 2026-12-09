package com.sakura.encryptor.ui.components

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.sakura.encryptor.R
import com.sakura.encryptor.ui.i18n.t

/**
 * What the container says about itself, next to what this client reads now.
 *
 * The two halves are deliberately separate. The stored copy comes from the
 * encrypted block inside the container and survives a damaged file name; the
 * current copy is what this device can tell from the name it sees. Showing them
 * in one merged list would hide exactly the disagreement worth noticing, so the
 * headings name the *source* of each value rather than the value's kind.
 *
 * A size mismatch gets its own block: the stored size is the plaintext length,
 * and a smaller reading means the container arrived truncated.
 */
@Composable
fun MetadataDialog(
    state: MetadataState,
    onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(t(R.string.meta_title)) },
        text = {
            Column(
                modifier = Modifier.verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                when {
                    state.loading -> Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                        Text(t(R.string.meta_reading), style = MaterialTheme.typography.bodySmall)
                    }

                    state.error != null -> Column(
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        // The failure is shown, but the current values still are:
                        // a container whose block cannot be read is exactly when
                        // the reader most wants to see what this device knows.
                        Text(
                            state.error,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.error,
                        )
                        HorizontalDivider(modifier = Modifier.padding(vertical = 2.dp))
                        SectionTitle(t(R.string.meta_current_title))
                        Field(t(R.string.meta_current_name), state.currentName)
                        Field(t(R.string.meta_current_size), formatBytes(state.currentSize))
                        Field(t(R.string.meta_current_type), state.currentType)
                    }

                    else -> {
                        // Only worth a heading when there is something to contrast.
                        if (state.stored != null) {
                            SectionTitle(t(R.string.meta_stored_title))
                            Field(t(R.string.meta_stored_name), state.stored["name"])
                            Field(t(R.string.meta_stored_type), state.stored["mime"])
                            Field(t(R.string.meta_stored_size), formatBytes(state.storedSize))
                        } else {
                            Text(t(R.string.meta_absent), style = MaterialTheme.typography.bodyMedium)
                            Text(
                                t(R.string.meta_absent_hint),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }

                        HorizontalDivider(modifier = Modifier.padding(vertical = 2.dp))
                        SectionTitle(t(R.string.meta_current_title))
                        Field(t(R.string.meta_current_name), state.currentName)
                        Field(t(R.string.meta_current_size), formatBytes(state.currentSize))
                        Field(t(R.string.meta_current_type), state.currentType)

                        if (state.isMismatch) {
                            Spacer(Modifier.height(4.dp))
                            Text(
                                t(R.string.meta_mismatch_title),
                                style = MaterialTheme.typography.labelLarge,
                                color = MaterialTheme.colorScheme.error,
                            )
                            Text(
                                t(
                                    R.string.meta_mismatch_hint,
                                    state.storedSize,
                                    state.currentSize,
                                ),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.error,
                            )
                        }
                    }
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) { Text(t(R.string.meta_close)) }
        },
    )
}

@Composable
private fun SectionTitle(text: String) {
    Text(
        text,
        style = MaterialTheme.typography.labelMedium,
        color = MaterialTheme.colorScheme.primary,
    )
}

/** One label/value pair; an absent value shows a dash rather than a blank. */
@Composable
private fun Field(label: String, value: String?) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(
            label,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.weight(0.4f),
        )
        Text(
            value?.takeIf { it.isNotBlank() } ?: "—",
            style = MaterialTheme.typography.bodySmall,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(0.6f),
        )
    }
}

/**
 * The three fields the panel needs, plus the loading and error states.
 *
 * [stored] is null when the container has no block, which is different from an
 * empty map and must not be collapsed into one.
 */
data class MetadataState(
    val loading: Boolean = false,
    val error: String? = null,
    val stored: Map<String, String>? = null,
    val currentName: String = "",
    val currentSize: Long = 0,
    val currentType: String = "",
) {
    /** The stored plaintext size, or null when it is absent or unparseable. */
    val storedSize: Long?
        get() = stored?.get("size")?.trim()?.toLongOrNull()

    /**
     * True only when both sizes are known and disagree.
     *
     * A container with no stored size cannot be inconsistent with anything, and
     * treating a missing value as zero would flag every old container.
     */
    val isMismatch: Boolean
        get() {
            val stored = storedSize ?: return false
            return stored > 0 && currentSize > 0 && stored != currentSize
        }
}

/** Human-readable byte count; the raw number stays available for comparison. */
fun formatBytes(bytes: Long?): String? {
    if (bytes == null || bytes < 0) return null
    if (bytes < 1024) return "$bytes B"
    val units = listOf("KB", "MB", "GB", "TB")
    var value = bytes.toDouble() / 1024
    var unit = 0
    while (value >= 1024 && unit < units.lastIndex) {
        value /= 1024
        unit++
    }
    return "%.1f %s (%d B)".format(value, units[unit], bytes)
}
