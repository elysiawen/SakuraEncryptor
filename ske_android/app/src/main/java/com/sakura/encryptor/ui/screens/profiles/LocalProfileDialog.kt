package com.sakura.encryptor.ui.screens.profiles

import com.sakura.encryptor.R
import com.sakura.encryptor.ui.i18n.t

import android.content.Intent
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Badge
import androidx.compose.material.icons.rounded.FolderOpen
import androidx.compose.material.icons.rounded.Key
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.sakura.encryptor.core.local.LocalLibraryRepository
import com.sakura.encryptor.data.db.LocalLibraryEntity
import kotlinx.coroutines.launch

/**
 * Create or edit one local library: a name, a granted folder, and its password.
 *
 * The folder picker grants the tree with persistable permission, so the choice
 * survives a restart. Saving also makes the library active, mirroring the cloud
 * profile editor — the thing the user just configured is the one they want.
 */
@Composable
fun LocalProfileDialog(
    existing: LocalLibraryEntity?,
    repository: LocalLibraryRepository,
    onDismiss: () -> Unit,
    onSaved: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    var name by remember(existing?.id) { mutableStateOf(existing?.name.orEmpty()) }
    var treeUri by remember(existing?.id) { mutableStateOf(existing?.treeUri.orEmpty()) }
    var password by remember(existing?.id) { mutableStateOf("") }
    var remember by remember(existing?.id) { mutableStateOf(existing?.remember ?: false) }
    var showPassword by remember { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    val folderPicker = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocumentTree(),
    ) { uri ->
        if (uri != null) {
            runCatching {
                context.contentResolver.takePersistableUriPermission(
                    uri,
                    Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
                )
            }
            treeUri = uri.toString()
            if (name.isBlank()) {
                name = folderLabel(uri.toString())
            }
        }
    }

    val canSave = name.isNotBlank() && treeUri.isNotBlank() &&
        (password.isNotBlank() || existing?.hasPassword == true)

    AlertDialog(
        onDismissRequest = { if (!saving) onDismiss() },
        title = {
            Text(if (existing == null) t(R.string.local_profile_add) else t(R.string.local_profile_edit))
        },
        text = {
            Column {
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it; error = null },
                    label = { Text(t(R.string.local_profile_name)) },
                    placeholder = { Text(t(R.string.local_profile_name_placeholder)) },
                    leadingIcon = { Icon(Icons.Rounded.Badge, contentDescription = null, modifier = Modifier.size(19.dp)) },
                    singleLine = true,
                    shape = MaterialTheme.shapes.medium,
                    modifier = Modifier.fillMaxWidth(),
                )

                Spacer(Modifier.height(12.dp))

                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable { folderPicker.launch(null) }
                        .height(52.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(
                        imageVector = Icons.Rounded.FolderOpen,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.size(20.dp),
                    )
                    Spacer(Modifier.width(12.dp))
                    Column(modifier = Modifier.weight(1f)) {
                        Text(t(R.string.local_profile_folder), style = MaterialTheme.typography.bodyMedium)
                        Text(
                            text = if (treeUri.isBlank()) {
                                t(R.string.local_profile_folder_missing)
                            } else {
                                folderLabel(treeUri)
                            },
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }

                Spacer(Modifier.height(12.dp))

                OutlinedTextField(
                    value = password,
                    onValueChange = { password = it; error = null },
                    label = {
                        Text(
                            if (existing?.hasPassword == true) {
                                t(R.string.local_profile_password_saved_keep)
                            } else {
                                t(R.string.local_profile_password)
                            },
                        )
                    },
                    leadingIcon = { Icon(Icons.Rounded.Key, contentDescription = null, modifier = Modifier.size(19.dp)) },
                    trailingIcon = {
                        IconButton(onClick = { showPassword = !showPassword }) {
                            Icon(
                                imageVector = if (showPassword) Icons.Rounded.VisibilityOff else Icons.Rounded.Visibility,
                                contentDescription = if (showPassword) {
                                    t(R.string.components_hide_password)
                                } else {
                                    t(R.string.components_show_password)
                                },
                                modifier = Modifier.size(19.dp),
                            )
                        }
                    },
                    visualTransformation = if (showPassword) {
                        VisualTransformation.None
                    } else {
                        PasswordVisualTransformation()
                    },
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                    singleLine = true,
                    shape = MaterialTheme.shapes.medium,
                    modifier = Modifier.fillMaxWidth(),
                )

                Spacer(Modifier.height(10.dp))

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(t(R.string.local_profile_remember), style = MaterialTheme.typography.bodyMedium)
                        Text(
                            text = t(R.string.components_sealed_android_keystore),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    Switch(checked = remember, onCheckedChange = { remember = it })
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
                    if (!canSave) {
                        error = if (treeUri.isBlank()) {
                            t(R.string.local_profile_folder_required)
                        } else {
                            t(R.string.components_enter_password)
                        }
                        return@TextButton
                    }
                    saving = true
                    scope.launch {
                        runCatching {
                            val id = repository.save(
                                id = existing?.id,
                                name = name,
                                treeUri = treeUri,
                                password = password.takeIf { it.isNotBlank() },
                                remember = remember,
                            )
                            repository.activateStored(id)
                            // A typed password that the user did not ask to
                            // remember still opens the vault now, so the screen
                            // behind the dialog is usable immediately.
                            if (password.isNotBlank() && !remember) {
                                repository.unlockActive(password, remember = false)
                            }
                        }.onSuccess {
                            onSaved()
                        }.onFailure {
                            saving = false
                            error = it.message ?: t(R.string.profiles_save_failed)
                        }
                    }
                },
                enabled = !saving,
            ) {
                Text(if (existing == null) t(R.string.profiles_save_enable) else t(R.string.profiles_save))
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !saving) { Text(t(R.string.security_cancel)) }
        },
    )
}

/** Readable tail of a SAF tree uri, e.g. `primary:DCIM/Sakura` → `Sakura`. */
private fun folderLabel(treeUri: String): String {
    val decoded = runCatching { Uri.decode(treeUri) }.getOrDefault(treeUri)
    return decoded.substringAfterLast(':').substringAfterLast('/').ifBlank {
        decoded.substringAfterLast(':')
    }
}
