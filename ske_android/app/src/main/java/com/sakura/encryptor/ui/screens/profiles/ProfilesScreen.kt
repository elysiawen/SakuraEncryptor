package com.sakura.encryptor.ui.screens.profiles

import com.sakura.encryptor.R
import com.sakura.encryptor.ui.i18n.t

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.Cloud
import androidx.compose.material.icons.rounded.Delete
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.FolderOpen
import androidx.compose.material.icons.rounded.Key
import androidx.compose.material.icons.rounded.LockOpen
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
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
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import com.sakura.encryptor.core.local.LocalLibraryRepository
import com.sakura.encryptor.core.profile.ProfileRepository
import com.sakura.encryptor.data.db.LocalLibraryEntity
import com.sakura.encryptor.data.db.ProfileEntity
import com.sakura.encryptor.ui.appContainer
import com.sakura.encryptor.ui.components.PrimaryButton
import com.sakura.encryptor.ui.components.SakuraTopBar
import com.sakura.encryptor.ui.components.StateMessage
import com.sakura.encryptor.ui.rememberAppViewModel
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

class ProfilesViewModel(
    private val profileRepository: ProfileRepository,
    private val localLibraryRepository: LocalLibraryRepository,
) : ViewModel() {

    val profiles: StateFlow<List<ProfileEntity>> = profileRepository.observeProfiles()
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), emptyList())

    val activeProfileId: StateFlow<Long?> = profileRepository.activeProfileId
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), null)

    val localLibraries: StateFlow<List<LocalLibraryEntity>> = localLibraryRepository.observeLibraries()
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), emptyList())

    val activeLocalId: StateFlow<Long?> = localLibraryRepository.activeId
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), null)

    fun activate(id: Long) {
        viewModelScope.launch { profileRepository.activateStored(id) }
    }

    fun delete(id: Long) {
        viewModelScope.launch { profileRepository.delete(id) }
    }

    fun activateLocal(id: Long) {
        viewModelScope.launch { localLibraryRepository.activateStored(id) }
    }

    fun deleteLocal(id: Long) {
        viewModelScope.launch { localLibraryRepository.delete(id) }
    }
}

/** Which half of the profile screen is showing. */
private enum class ProfilesTab {
    CLOUD,
    LOCAL;

    val label: String
        get() = when (this) {
            CLOUD -> t(R.string.local_profile_cloud)
            LOCAL -> t(R.string.local_profile_local)
        }
}

@Composable
fun ProfilesScreen(
    initialTab: String,
    onEditProfile: (Long?) -> Unit,
    onBack: () -> Unit,
) {
    val viewModel = rememberAppViewModel { container ->
        ProfilesViewModel(
            profileRepository = container.profileRepository,
            localLibraryRepository = container.localLibraryRepository,
        )
    }
    val localRepository = appContainer().localLibraryRepository

    val profiles by viewModel.profiles.collectAsStateWithLifecycle()
    val activeProfileId by viewModel.activeProfileId.collectAsStateWithLifecycle()
    val localLibraries by viewModel.localLibraries.collectAsStateWithLifecycle()
    val activeLocalId by viewModel.activeLocalId.collectAsStateWithLifecycle()

    var tab by remember(initialTab) {
        mutableStateOf(if (initialTab == "local") ProfilesTab.LOCAL else ProfilesTab.CLOUD)
    }
    var pendingDelete by remember { mutableStateOf<ProfileEntity?>(null) }
    var pendingDeleteLocal by remember { mutableStateOf<LocalLibraryEntity?>(null) }
    var editingLocal by remember { mutableStateOf<LocalLibraryEntity?>(null) }
    var showLocalDialog by remember { mutableStateOf(false) }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .statusBarsPadding(),
    ) {
        SakuraTopBar(
            title = if (tab == ProfilesTab.CLOUD) {
                t(R.string.profiles_cloud_profiles)
            } else {
                t(R.string.local_profile_title)
            },
            subtitle = if (tab == ProfilesTab.CLOUD) {
                if (profiles.isEmpty()) {
                    t(R.string.profiles_profiles)
                } else {
                    t(R.string.profiles_profile, profiles.size)
                }
            } else {
                if (localLibraries.isEmpty()) {
                    t(R.string.local_profile_no_libraries)
                } else {
                    t(R.string.profiles_profile, localLibraries.size)
                }
            },
            onBack = onBack,
            actions = {
                IconButton(
                    onClick = {
                        if (tab == ProfilesTab.CLOUD) {
                            onEditProfile(null)
                        } else {
                            editingLocal = null
                            showLocalDialog = true
                        }
                    },
                ) {
                    Icon(Icons.Rounded.Add, contentDescription = t(R.string.profiles_add_profile))
                }
            },
        )

        SingleChoiceSegmentedButtonRow(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 4.dp),
        ) {
            ProfilesTab.entries.forEachIndexed { index, item ->
                SegmentedButton(
                    selected = tab == item,
                    onClick = { tab = item },
                    shape = SegmentedButtonDefaults.itemShape(
                        index = index,
                        count = ProfilesTab.entries.size,
                    ),
                ) {
                    Text(item.label)
                }
            }
        }

        if (tab == ProfilesTab.CLOUD) {
            if (profiles.isEmpty()) {
                StateMessage(
                    icon = Icons.Rounded.Cloud,
                    title = t(R.string.browse_cloud_profiles_yet),
                    message = t(R.string.profiles_one_profile_one_a_list_open_list_account),
                )
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 24.dp),
                ) {
                    PrimaryButton(
                        text = t(R.string.profiles_add_profile),
                        onClick = { onEditProfile(null) },
                        icon = Icons.Rounded.Add,
                    )
                }
            } else {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = androidx.compose.foundation.layout.PaddingValues(
                        horizontal = 16.dp,
                        vertical = 8.dp,
                    ),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    items(items = profiles, key = { it.id }) { profile ->
                        ProfileCard(
                            profile = profile,
                            isActive = profile.id == activeProfileId,
                            onSelect = { viewModel.activate(profile.id) },
                            onEdit = { onEditProfile(profile.id) },
                            onDelete = { pendingDelete = profile },
                        )
                    }

                    item {
                        Spacer(Modifier.height(6.dp))
                        PrimaryButton(
                            text = t(R.string.profiles_add_profile),
                            onClick = { onEditProfile(null) },
                            icon = Icons.Rounded.Add,
                        )
                        Spacer(Modifier.height(24.dp))
                    }
                }
            }
        } else {
            LocalLibraryList(
                libraries = localLibraries,
                activeId = activeLocalId,
                onSelect = viewModel::activateLocal,
                onEdit = { editingLocal = it; showLocalDialog = true },
                onDelete = { pendingDeleteLocal = it },
                onAdd = { editingLocal = null; showLocalDialog = true },
            )
        }
    }

    pendingDelete?.let { profile ->
        AlertDialog(
            onDismissRequest = { pendingDelete = null },
            title = { Text(t(R.string.profiles_delete_profile2)) },
            text = {
                Text(
                    t(R.string.profiles_deletes_saved_password_n, profile.name) +
                        t(R.string.profiles_encrypted_files_cloud_deleted_re_adding)
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    viewModel.delete(profile.id)
                    pendingDelete = null
                }) { Text(t(R.string.browse_delete)) }
            },
            dismissButton = {
                TextButton(onClick = { pendingDelete = null }) { Text(t(R.string.security_cancel)) }
            },
        )
    }

    pendingDeleteLocal?.let { library ->
        AlertDialog(
            onDismissRequest = { pendingDeleteLocal = null },
            title = { Text(t(R.string.local_profile_delete_title)) },
            text = {
                Text(
                    t(R.string.local_profile_delete_message, library.name) +
                        if (library.id == activeLocalId) {
                            "\n" + t(R.string.local_profile_active_deleted_locks)
                        } else {
                            ""
                        }
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    viewModel.deleteLocal(library.id)
                    pendingDeleteLocal = null
                }) { Text(t(R.string.browse_delete)) }
            },
            dismissButton = {
                TextButton(onClick = { pendingDeleteLocal = null }) { Text(t(R.string.security_cancel)) }
            },
        )
    }

    if (showLocalDialog) {
        LocalProfileDialog(
            existing = editingLocal,
            repository = localRepository,
            onDismiss = { showLocalDialog = false },
            onSaved = {
                showLocalDialog = false
                editingLocal = null
                tab = ProfilesTab.LOCAL
            },
        )
    }
}

@Composable
private fun LocalLibraryList(
    libraries: List<LocalLibraryEntity>,
    activeId: Long?,
    onSelect: (Long) -> Unit,
    onEdit: (LocalLibraryEntity) -> Unit,
    onDelete: (LocalLibraryEntity) -> Unit,
    onAdd: () -> Unit,
) {
    if (libraries.isEmpty()) {
        StateMessage(
            icon = Icons.Rounded.FolderOpen,
            title = t(R.string.local_profile_no_libraries),
            message = t(R.string.local_profile_empty_hint),
        )
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 24.dp),
        ) {
            PrimaryButton(
                text = t(R.string.local_profile_add),
                onClick = onAdd,
                icon = Icons.Rounded.Add,
            )
        }
        return
    }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = androidx.compose.foundation.layout.PaddingValues(
            horizontal = 16.dp,
            vertical = 8.dp,
        ),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        items(items = libraries, key = { it.id }) { library ->
            LocalLibraryCard(
                library = library,
                isActive = library.id == activeId,
                onSelect = { onSelect(library.id) },
                onEdit = { onEdit(library) },
                onDelete = { onDelete(library) },
            )
        }

        item {
            Spacer(Modifier.height(6.dp))
            PrimaryButton(
                text = t(R.string.local_profile_add),
                onClick = onAdd,
                icon = Icons.Rounded.Add,
            )
            Spacer(Modifier.height(24.dp))
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun LocalLibraryCard(
    library: LocalLibraryEntity,
    isActive: Boolean,
    onSelect: () -> Unit,
    onEdit: () -> Unit,
    onDelete: () -> Unit,
) {
    Surface(
        shape = MaterialTheme.shapes.large,
        color = if (isActive) {
            MaterialTheme.colorScheme.primaryContainer
        } else {
            MaterialTheme.colorScheme.surface
        },
        border = BorderStroke(
            1.dp,
            if (isActive) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.outlineVariant,
        ),
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onSelect),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 14.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Surface(
                shape = MaterialTheme.shapes.medium,
                color = if (isActive) {
                    MaterialTheme.colorScheme.primary
                } else {
                    MaterialTheme.colorScheme.surfaceVariant
                },
                modifier = Modifier.size(44.dp),
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(
                        imageVector = Icons.Rounded.FolderOpen,
                        contentDescription = null,
                        tint = if (isActive) {
                            MaterialTheme.colorScheme.onPrimary
                        } else {
                            MaterialTheme.colorScheme.onSurfaceVariant
                        },
                        modifier = Modifier.size(21.dp),
                    )
                }
            }

            Spacer(Modifier.width(14.dp))

            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = library.name,
                    style = MaterialTheme.typography.titleMedium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Spacer(Modifier.height(3.dp))
                Text(
                    text = folderLabel(library.treeUri),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Spacer(Modifier.height(6.dp))
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (isActive) {
                        MiniBadge(text = t(R.string.profiles_use), highlighted = true)
                    }
                    MiniBadge(
                        text = if (library.hasPassword) {
                            t(R.string.local_profile_password_remembered)
                        } else {
                            t(R.string.local_profile_password_required)
                        },
                        icon = Icons.Rounded.LockOpen,
                    )
                }
            }

            IconButton(onClick = onEdit) {
                Icon(Icons.Rounded.Edit, contentDescription = t(R.string.profiles_edit))
            }
            IconButton(onClick = onDelete) {
                Icon(Icons.Rounded.Delete, contentDescription = t(R.string.browse_delete))
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ProfileCard(
    profile: ProfileEntity,
    isActive: Boolean,
    onSelect: () -> Unit,
    onEdit: () -> Unit,
    onDelete: () -> Unit,
) {
    Surface(
        shape = MaterialTheme.shapes.large,
        color = if (isActive) {
            MaterialTheme.colorScheme.primaryContainer
        } else {
            MaterialTheme.colorScheme.surface
        },
        border = BorderStroke(
            1.dp,
            if (isActive) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.outlineVariant,
        ),
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onSelect),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 14.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Surface(
                shape = MaterialTheme.shapes.medium,
                color = if (isActive) {
                    MaterialTheme.colorScheme.primary
                } else {
                    MaterialTheme.colorScheme.surfaceVariant
                },
                modifier = Modifier.size(44.dp),
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(
                        imageVector = Icons.Rounded.Cloud,
                        contentDescription = null,
                        tint = if (isActive) {
                            MaterialTheme.colorScheme.onPrimary
                        } else {
                            MaterialTheme.colorScheme.onSurfaceVariant
                        },
                        modifier = Modifier.size(21.dp),
                    )
                }
            }

            Spacer(Modifier.width(14.dp))

            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = profile.name,
                    style = MaterialTheme.typography.titleMedium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Spacer(Modifier.height(3.dp))
                Text(
                    text = if (profile.hasServer) {
                        profile.server + if (profile.username.isNotBlank()) " · ${profile.username}" else ""
                    } else {
                        t(R.string.profiles_server_address_missing)
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Spacer(Modifier.height(6.dp))
                // FlowRow, not Row: the active card also carries "使用中", and on
                // a narrow screen a plain Row squeezes the last badge until its
                // text wraps one character per line.
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (isActive) {
                        MiniBadge(text = t(R.string.profiles_use), highlighted = true)
                    }
                    MiniBadge(
                        text = profile.remoteProvider.label,
                        icon = Icons.Rounded.Cloud,
                    )
                    MiniBadge(
                        text = if (profile.canAutoUnlock) t(R.string.profiles_password_remembered) else t(R.string.profiles_password_required_switch),
                        icon = Icons.Rounded.LockOpen,
                    )
                    if (profile.hasServer) {
                        MiniBadge(
                            text = if (profile.canAutoLogin) t(R.string.profiles_auto_sign) else t(R.string.profiles_manual_sign),
                            icon = Icons.Rounded.Key,
                        )
                    }
                }
            }

            IconButton(onClick = onEdit) {
                Icon(Icons.Rounded.Edit, contentDescription = t(R.string.profiles_edit))
            }
            IconButton(onClick = onDelete) {
                Icon(Icons.Rounded.Delete, contentDescription = t(R.string.browse_delete))
            }
        }
    }
}

@Composable
private fun MiniBadge(
    text: String,
    highlighted: Boolean = false,
    icon: ImageVector? = null,
) {
    Surface(
        shape = MaterialTheme.shapes.small,
        color = if (highlighted) {
            MaterialTheme.colorScheme.primary
        } else {
            MaterialTheme.colorScheme.surfaceVariant
        },
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 7.dp, vertical = 3.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (icon != null) {
                Icon(
                    imageVector = icon,
                    contentDescription = null,
                    tint = if (highlighted) {
                        MaterialTheme.colorScheme.onPrimary
                    } else {
                        MaterialTheme.colorScheme.onSurfaceVariant
                    },
                    modifier = Modifier.size(11.dp),
                )
                Spacer(Modifier.width(3.dp))
            }
            Text(
                text = text,
                style = MaterialTheme.typography.labelSmall,
                color = if (highlighted) {
                    MaterialTheme.colorScheme.onPrimary
                } else {
                    MaterialTheme.colorScheme.onSurfaceVariant
                },
                // A badge is a single-line label; wrapping it character by
                // character is never what a squeezed layout should degrade to.
                maxLines = 1,
                softWrap = false,
            )
        }
    }
}

/** Readable tail of a SAF tree uri, e.g. `primary:DCIM/Sakura` → `Sakura`. */
private fun folderLabel(treeUri: String): String {
    val decoded = runCatching { android.net.Uri.decode(treeUri) }.getOrDefault(treeUri)
    return decoded.substringAfterLast(':').substringAfterLast('/').ifBlank {
        decoded.substringAfterLast(':')
    }
}
