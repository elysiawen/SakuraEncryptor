package com.sakura.encryptor.ui.components

import com.sakura.encryptor.R
import com.sakura.encryptor.ui.i18n.t

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Visibility
import androidx.compose.material.icons.rounded.VisibilityOff
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

/**
 * Compact prompt for the standalone local password.
 *
 * Shown on demand — from the local browser or the encrypt screen — rather than
 * blocking either screen up front. [showRemember] is false for the encrypt
 * workbench, which deliberately never stores its password: a key that can
 * decrypt everything should not sit on disk just because a checkbox was left
 * ticked once.
 */
@Composable
fun LocalUnlockDialog(
    initialRemember: Boolean,
    onDismiss: () -> Unit,
    onSubmit: suspend (password: String, remember: Boolean) -> Unit,
    onUnlocked: () -> Unit,
    title: String = t(R.string.components_enter_local_password),
    message: String = t(R.string.components_local_ske_files_use_their_own),
    /** Label of the confirm action, e.g. "解锁" when browsing or "加密" when encrypting. */
    confirmLabel: String = t(R.string.components_unlock),
    /** Whether to offer the "remember password" opt-in at all. */
    showRemember: Boolean = true,
) {
    val scope = rememberCoroutineScope()

    var password by remember { mutableStateOf("") }
    var remember by remember(initialRemember) { mutableStateOf(initialRemember && showRemember) }
    var showPassword by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = {
            Column {
                Text(
                    text = message,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Spacer(Modifier.height(14.dp))
                OutlinedTextField(
                    value = password,
                    onValueChange = {
                        password = it
                        error = null
                    },
                    label = { Text(t(R.string.components_local_password)) },
                    singleLine = true,
                    trailingIcon = {
                        IconButton(onClick = { showPassword = !showPassword }) {
                            Icon(
                                imageVector = if (showPassword) {
                                    Icons.Rounded.VisibilityOff
                                } else {
                                    Icons.Rounded.Visibility
                                },
                                contentDescription = if (showPassword) t(R.string.components_hide_password) else t(R.string.components_show_password),
                                modifier = Modifier.size(19.dp),
                            )
                        }
                    },
                    visualTransformation = if (showPassword) {
                        VisualTransformation.None
                    } else {
                        PasswordVisualTransformation()
                    },
                    keyboardOptions = KeyboardOptions(
                        keyboardType = KeyboardType.Password,
                        imeAction = ImeAction.Done,
                    ),
                    shape = MaterialTheme.shapes.medium,
                    modifier = Modifier.fillMaxWidth(),
                )
                Spacer(Modifier.height(10.dp))
                if (showRemember) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(t(R.string.components_remember_password), style = MaterialTheme.typography.bodyMedium)
                            Text(
                                text = t(R.string.components_sealed_android_keystore),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        Switch(checked = remember, onCheckedChange = { remember = it })
                    }
                }
                if (error != null) {
                    Spacer(Modifier.height(10.dp))
                    Text(
                        text = error.orEmpty(),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
            }
        },
        confirmButton = {
            TextButton(
                onClick = {
                    if (password.isEmpty()) {
                        error = t(R.string.components_enter_password)
                        return@TextButton
                    }
                    busy = true
                    scope.launch {
                        runCatching { onSubmit(password, if (showRemember) remember else false) }
                            .onSuccess {
                                busy = false
                                onUnlocked()
                            }
                            .onFailure {
                                busy = false
                                error = it.message ?: t(R.string.components_unlock_failed)
                            }
                    }
                }
            ) {
                Text(if (busy) t(R.string.components_text, confirmLabel) else confirmLabel)
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(t(R.string.security_cancel)) }
        },
    )
}
