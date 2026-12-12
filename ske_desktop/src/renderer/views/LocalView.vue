<template>
  <div class="local">
    <!-- Locked: each local folder has its own password, like a cloud profile. -->
    <div v-if="!local.unlocked && local.libraries.length" class="gate">
      <form class="gate-card" @submit.prevent="unlock">
        <h2>{{ $t('local.unlockTitle') }}</h2>
        <p>{{ $t('local.unlockDesc') }}</p>
        <select class="gate-lib" :value="local.activeId" @change="switchLibrary">
          <option v-for="lib in local.libraries" :key="lib.id" :value="lib.id">
            {{ lib.name }}
          </option>
        </select>
        <input
          v-model="password"
          type="password"
          autocomplete="off"
          :placeholder="$t('local.passwordPlaceholder')"
          :disabled="busy"
        />
        <button class="primary" type="submit" :disabled="busy || !password">
          {{ busy ? $t('local.verifying') : $t('local.unlock') }}
        </button>
        <button class="ghost" type="button" :disabled="busy" @click="$router.push('/profiles?tab=local')">
          {{ $t('local.manageConfigs') }}
        </button>
      </form>
    </div>

    <template v-else>
      <div class="toolbar">
        <nav v-if="local.root" class="crumbs">
          <template v-for="(crumb, index) in localCrumbs()" :key="crumb.path">
            <span v-if="index" class="sep">/</span>
            <button
              class="crumb"
              type="button"
              :disabled="index === localCrumbs().length - 1"
              @click="loadLocal(crumb.path)"
            >
              {{ crumb.label }}
            </button>
          </template>
        </nav>
        <span v-else class="muted">{{ $t('local.noRoot') }}</span>

        <div class="tools">
          <!-- One config per folder, each with its own password; this picks
               which one the breadcrumbs below are relative to. -->
          <select
            v-if="local.libraries.length"
            class="root-select"
            :value="local.activeId"
            :title="local.root"
            @change="switchLibrary"
          >
            <option v-for="lib in local.libraries" :key="lib.id" :value="lib.id">
              {{ lib.name }}
            </option>
          </select>
          <button
            class="ghost sm"
            type="button"
            :class="{ on: selectMode }"
            :disabled="!local.entries.length && !selectMode"
            @click="toggleSelectMode"
          >
            {{ selectMode ? $t('common.done') : $t('files.selectMode') }}
          </button>
          <button class="ghost sm" type="button" :disabled="!local.root" @click="loadLocal(local.path)">
            {{ $t('files.refresh') }}
          </button>
          <!-- Nothing to lock without a config, so the button only appears once
               one exists. -->
          <button v-if="local.libraries.length" class="ghost sm" type="button" @click="lock">
            {{ $t('local.lock') }}
          </button>
          <button class="ghost sm" type="button" @click="$router.push('/profiles?tab=local')">
            {{ $t('local.manageConfigs') }}
          </button>
          <!-- Far right, where a view switch belongs: it changes how the folder
               is drawn, not what happens to it. -->
          <div class="segmented">
            <button
              type="button"
              :class="{ on: view === 'grid' }"
              :title="$t('files.gridView')"
              @click="view = 'grid'"
            >
              {{ $t('files.grid') }}
            </button>
            <button
              type="button"
              :class="{ on: view === 'list' }"
              :title="$t('files.listView')"
              @click="view = 'list'"
            >
              {{ $t('files.list') }}
            </button>
          </div>
        </div>
      </div>

      <div v-if="selectMode" class="sel-bar">
        <span class="sel-count">{{ $t('files.selectedCount', { count: selected.size }) }}</span>
        <div class="sel-actions">
          <button class="ghost sm" type="button" @click="selectAll">{{ $t('files.selectAll') }}</button>
          <button
            class="ghost sm"
            type="button"
            :disabled="!selected.size"
            @click="clearSelection"
          >
            {{ $t('files.clearSelection') }}
          </button>
          <button
            class="ghost sm"
            type="button"
            :disabled="!downloadableSelected.length"
            @click="downloadSelected"
          >
            {{ $t('files.download') }}
          </button>
          <button
            class="danger sm"
            type="button"
            :disabled="!selected.size"
            @click="openDeleteSelected"
          >
            {{ $t('common.delete') }}
          </button>
        </div>
      </div>

      <div class="body" @click.self="clearSelection" @contextmenu.prevent="openMenu($event, null)">
        <EmptyState
          v-if="!local.root"
          icon="📁"
          :title="$t('local.emptyRootTitle')"
          :description="$t('local.emptyRootDesc')"
          :action-text="$t('local.emptyRootAction')"
          @action="$router.push('/profiles?tab=local')"
        />

        <div v-else-if="local.loading && !local.entries.length" class="centre"><span class="spinner" /></div>

        <EmptyState
          v-else-if="local.error"
          icon="⚠"
          :title="$t('local.readFailed')"
          :description="local.error"
          :action-text="$t('common.retry')"
          @action="loadLocal(local.path)"
        />

        <EmptyState
          v-else-if="!local.entries.length"
          icon="🗂"
          :title="$t('files.emptyDirTitle')"
          :description="$t('local.emptyDirDesc')"
        />

        <div v-else-if="view === 'grid'" class="grid" @click.self="clearSelection">
          <button
            v-for="(entry, i) in local.entries"
            :key="entry.storedName"
            class="tile stagger-in"
            :class="{ selected: selected.has(entry.path) }"
            :style="{ '--i': i }"
            type="button"
            :title="entry.name"
            :aria-pressed="selectMode ? selected.has(entry.path) : undefined"
            @click="onRowClick($event, entry)"
            @contextmenu.prevent.stop="openMenu($event, entry)"
          >
            <div class="art">
              <span v-if="selectMode" class="check" aria-hidden="true">
                {{ selected.has(entry.path) ? '✓' : '' }}
              </span>
              <span class="glyph" aria-hidden="true">
                <IconImage v-if="entry.kind === 'image'" />
                <template v-else>{{ glyph(entry) }}</template>
              </span>
              <span v-if="entry.kind === 'video' && !entry.locked" class="play-badge" aria-hidden="true">
                ▶
              </span>
              <!-- Only the states worth noticing: most entries here are containers,
                   so stamping "encrypted" on every tile would be noise. Text tags
                   are a list-view affordance; a tile only has room for marks. -->
              <span
                v-if="entry.locked || !entry.encrypted"
                class="badge badge-file tile-tag"
                :class="tagClass(entry)"
              >
                {{ tagLabel(entry) }}
              </span>
              <span v-if="!entry.isDir && entry.size" class="badge badge-file size-badge mono">
                {{ formatSize(entry.size) }}
              </span>
            </div>
            <div class="label">{{ entry.name }}</div>
          </button>
        </div>

        <div v-else class="rows" @click.self="clearSelection">
          <button
            v-for="(entry, i) in local.entries"
            :key="entry.storedName"
            class="row-item stagger-in"
            :class="{ selected: selected.has(entry.path) }"
            :style="{ '--i': i }"
            type="button"
            :aria-pressed="selectMode ? selected.has(entry.path) : undefined"
            @click="onRowClick($event, entry)"
            @contextmenu.prevent.stop="openMenu($event, entry)"
          >
            <span v-if="selectMode" class="check" aria-hidden="true">
              {{ selected.has(entry.path) ? '✓' : '' }}
            </span>
            <span class="glyph">
              <IconImage v-if="entry.kind === 'image'" />
              <template v-else>{{ glyph(entry) }}</template>
            </span>
            <span class="name">{{ entry.name }}</span>
            <span class="badge badge-file" :class="tagClass(entry)">{{ tagLabel(entry) }}</span>
            <span class="size mono">{{ entry.isDir ? '—' : formatSize(entry.size) }}</span>
          </button>
        </div>
      </div>

      <ContextMenu
        :show="menu.show"
        :x="menu.x"
        :y="menu.y"
        :items="menu.items"
        @close="menu.show = false"
      />

      <MetadataDialog
        :visible="meta.show"
        :info="meta.info"
        :loading="meta.loading"
        :error="meta.error"
        @close="meta.show = false"
      />

      <PromptDialog
        :visible="mkdir.show"
        :title="$t('files.mkdirTitle')"
        :description="$t('local.mkdirDesc')"
        :placeholder="$t('files.folderNamePlaceholder')"
        :confirm-text="$t('files.create')"
        :checkbox-label="$t('files.encryptName')"
        :checked-by-default="true"
        :busy="mkdir.busy"
        :error="mkdir.error"
        @cancel="mkdir.show = false"
        @submit="submitMkdir"
      />

      <PromptDialog
        :visible="rename.show"
        :title="rename.target?.isDir ? $t('files.renameFolder') : $t('files.rename')"
        :description="$t('files.renameDesc')"
        :placeholder="$t('files.newNamePlaceholder')"
        :initial-value="rename.target?.name || ''"
        :select-stem="!rename.target?.isDir"
        :confirm-text="$t('files.rename')"
        :busy="rename.busy"
        :error="rename.error"
        @cancel="rename.show = false"
        @submit="submitRename"
      />

      <ConfirmDialog
        :visible="removal.show"
        :title="$t('files.deleteTitle')"
        :description="removalDescription"
        :busy="removal.busy"
        :error="removal.error"
        @cancel="removal.show = false"
        @confirm="submitDelete"
      />
    </template>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import ConfirmDialog from '../components/ConfirmDialog.vue'
import ContextMenu from '../components/ContextMenu.vue'
import MetadataDialog from '../components/MetadataDialog.vue'
import EmptyState from '../components/EmptyState.vue'
import IconImage from '../components/IconImage.vue'
import PromptDialog from '../components/PromptDialog.vue'
import {
  copyable,
  copyEntryLink,
  listExternalPlayers,
  openEntryExternally,
  playerMenuItems,
} from '../state/media-link.js'
import { toast } from '../state/session.js'
import {
  formatSize,
  loadLocal,
  local,
  localCrumbs,
  lockLocal,
  makeFolder,
  playLocalEntry,
  refreshLocalStatus,
  removeEntries,
  renameEntry,
  selectLocalLibrary,
  unlockLocal,
} from '../state/local.js'
import { enqueueDownload, enqueueFolderDownload } from '../state/downloads.js'
import { t } from '../i18n.js'

const password = ref('')
const busy = ref(false)

/**
 * Grid or list, the same pair the cloud library offers.
 *
 * Local entries have no stored preview — a container's artwork would cost a
 * decrypt per tile — so the grid shows type glyphs rather than thumbnails. It
 * still reads faster for browsing a folder; the list stays the place to compare
 * names, tags and sizes.
 */
const view = ref('grid')

onMounted(async () => {
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('focus', syncOnFocus)
  await refreshLocalStatus()
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('focus', syncOnFocus)
})

/**
 * The opener window can switch the library behind this page's back: opening a
 * `.ske` from Explorer activates its folder in main. Re-reading on focus keeps
 * the listing and the active config from drifting apart.
 */
async function syncOnFocus() {
  const before = `${local.activeId}|${local.root}`
  await refreshLocalStatus()
  if (`${local.activeId}|${local.root}` === before) return
  if (local.unlocked && local.root) await loadLocal('/')
}

async function unlock() {
  busy.value = true
  try {
    await unlockLocal(password.value)
    password.value = ''
    toast(t('local.unlocked'), 'ok')
  } catch (err) {
    toast(err.message, 'error')
  } finally {
    busy.value = false
  }
}

// Configs are edited on the profiles page; this picker only switches between
// them, since a remembered password opens the folder straight away.
async function switchLibrary(event) {
  const id = event.target.value
  if (!id || id === local.activeId) return
  try {
    await selectLocalLibrary(id)
    password.value = ''
  } catch (err) {
    toast(err.message, 'error')
  }
}

async function lock() {
  await lockLocal()
  toast(t('local.lockedToast'))
}

// ── Selection ──
// Picking is an explicit mode: the toolbar button turns row clicks into marks
// instead of opens, so nothing depends on remembering a modifier key. Shift
// still extends the range from the last row touched.
const selectMode = ref(false)
const selected = reactive(new Set())
const anchor = ref('')

const selectedEntries = computed(() =>
  local.entries.filter((entry) => selected.has(entry.path)),
)
const downloadableSelected = computed(() => selectedEntries.value.filter(isDownloadable))

// Navigating or locking ends the gesture: the marks belong to the folder and
// session they were made in.
watch(() => local.path, exitSelectMode)
watch(
  () => local.unlocked,
  (value) => {
    if (!value) exitSelectMode()
  },
)

// A reload can drop entries that are still marked, so the set is pruned to what
// the listing actually returned instead of leaking stale keys.
watch(
  () => local.entries,
  () => {
    const alive = new Set(local.entries.map((entry) => entry.path))
    for (const key of [...selected]) if (!alive.has(key)) selected.delete(key)
    if (!alive.has(anchor.value)) anchor.value = ''
  },
)

function toggleSelectMode() {
  if (selectMode.value) exitSelectMode()
  else {
    selectMode.value = true
    anchor.value = ''
  }
}

function exitSelectMode() {
  selectMode.value = false
  clearSelection()
}

function selectAll() {
  for (const entry of local.entries) selected.add(entry.path)
  if (local.entries.length) anchor.value = local.entries[0].path
}

function clearSelection() {
  if (selected.size) selected.clear()
  anchor.value = ''
}

function toggleSelection(entry) {
  if (selected.has(entry.path)) selected.delete(entry.path)
  else selected.add(entry.path)
  anchor.value = entry.path
}

function extendSelection(entry) {
  const entries = local.entries
  const to = entries.findIndex((item) => item.path === entry.path)
  if (to < 0) return

  const from = entries.findIndex((item) => item.path === anchor.value)
  if (from < 0) {
    selected.add(entry.path)
    anchor.value = entry.path
    return
  }

  // The anchor is kept so dragging the far end back and forth stays stable.
  const [start, end] = from <= to ? [from, to] : [to, from]
  selected.clear()
  for (let index = start; index <= end; index += 1) selected.add(entries[index].path)
}

function onRowClick(event, entry) {
  if (!selectMode.value) {
    clearSelection()
    activate(entry).catch((err) => toast(err.message, 'error'))
    return
  }

  // Marking never opens: a click toggles, Shift grabs the range in one go.
  if (event.shiftKey) extendSelection(entry)
  else toggleSelection(entry)
}

function onKeydown(event) {
  const tag = event.target?.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || event.target?.isContentEditable) return

  if (event.key === 'Escape' && (selectMode.value || selected.size)) {
    exitSelectMode()
    return
  }

  const selectAllPressed = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a'
  if (selectAllPressed && local.entries.length) {
    event.preventDefault()
    selectMode.value = true
    selectAll()
  }
}

async function activate(entry) {
  if (entry.isDir) {
    loadLocal(entry.path)
    return
  }

  await playLocalEntry(entry)
}

async function download(entry) {
  try {
    await enqueueDownload({ mode: 'local', path: entry.path, name: entry.name })
    toast(t('files.queuedOne', { name: entry.name }), 'ok')
  } catch (err) {
    toast(err.message, 'error')
  }
}

/** Folders download as a tree; main walks them because only it holds the names. */
async function downloadFolder(entry) {
  try {
    const res = await enqueueFolderDownload({
      mode: 'local',
      path: entry.path,
      name: entry.name,
    })
    toast(t('files.queuedFolder', { name: entry.name, count: res.queued }), 'ok')
    if (res.skipped) toast(t('files.skippedLocked', { count: res.skipped }), 'error')
  } catch (err) {
    toast(err.message, 'error')
  }
}

/** Folders are walked; only a container that decrypted has bytes to write out. */
function isDownloadable(entry) {
  return entry.isDir || (entry.encrypted && !entry.locked)
}

/** Queue a batch one by one: `enqueueDownload` reports failures per file. */
async function downloadMany(entries) {
  let queued = 0
  let skipped = 0
  let failure = null

  for (const entry of entries) {
    try {
      if (entry.isDir) {
        const res = await enqueueFolderDownload({
          mode: 'local',
          path: entry.path,
          name: entry.name,
        })
        queued += res.queued || 0
        skipped += res.skipped || 0
      } else {
        await enqueueDownload({ mode: 'local', path: entry.path, name: entry.name })
        queued += 1
      }
    } catch (err) {
      failure = failure || err
    }
  }

  if (queued) toast(t('files.queuedMany', { count: queued }), 'ok')
  if (skipped) toast(t('files.skippedLocked', { count: skipped }), 'error')
  if (failure) toast(failure.message, 'error')
}

function downloadSelected() {
  const targets = downloadableSelected.value
  if (!targets.length) {
    toast(t('local.nothingDownloadable'), 'error')
    return
  }
  downloadMany(targets)
}

// ── Context menu ──
// Same gesture and option set as the cloud library, applied to the directory on
// disk: new folder on the background, open/download/rename/delete on an entry.
const menu = reactive({ show: false, x: 0, y: 0, items: [] })

// The metadata panel: info is null until the read finishes, and stays null
// when the container carries no block (which is a valid answer, not an error).
const meta = reactive({ show: false, loading: false, error: '', info: null })
const MENU_WIDTH = 184
const MENU_ITEM_HEIGHT = 32
/** A hairline plus its margins; only the menu's own bounds calculation needs it. */
const MENU_SEPARATOR_HEIGHT = 9
const MENU_PADDING = 12

/**
 * Flatten action groups into menu items, with a divider between them.
 *
 * Categories are what make a six-item menu scannable: playing, transferring and
 * managing a file are different kinds of act and should not read as one list.
 */
function grouped(groups) {
  const items = []
  for (const group of groups) {
    if (!group.length) continue
    if (items.length) items.push({ separator: true })
    items.push(...group)
  }
  return items
}

function buildMenu(entry, players = []) {
  if (!entry) {
    return grouped([
      [
        { label: t('files.mkdirTitle'), icon: '📁', action: openMkdir },
        { label: t('files.refresh'), icon: '🔄', action: () => loadLocal(local.path) },
      ],
    ])
  }

  // Right-clicking a marked row acts on the whole selection; anything else is a
  // single target. Renaming has no batch form, so it is single-entry only.
  const marked = selected.has(entry.path) && selected.size > 1
  const targets = marked ? [...selectedEntries.value] : [entry]

  if (targets.length > 1) {
    const items = targets.filter(isDownloadable)
    return grouped([
      [
        {
          label: t('files.downloadItems', { count: items.length }),
          icon: '⤓',
          disabled: !items.length,
          action: () => downloadMany(items),
        },
      ],
      [{ label: t('files.clearSelection'), icon: '✕', action: clearSelection }],
      [
        {
          label: t('files.deleteCount', { count: targets.length }),
          icon: '🗑️',
          danger: true,
          action: () => openDeleteMany(targets),
        },
      ],
    ])
  }

  // File actions first, playback in the middle, and destruction on its own at
  // the bottom where a mis-aimed click cannot reach it on the way to something
  // else. Opening is a left click, so the menu carries only the extras.
  const file = []
  if (entry.isDir) {
    file.push({
      label: t('files.downloadFolder'),
      icon: '⤓',
      action: () => downloadFolder(entry),
    })
  } else if (entry.encrypted) {
    // Only containers are worth writing out again: a plain file already is one.
    file.push({
      label: t('files.download'),
      icon: '⤓',
      disabled: entry.locked,
      action: () => download(entry),
    })
  }
  file.push({ label: t('files.rename'), icon: '✏️', action: () => openRename(entry) })

  const playback = []
  if (copyable(entry)) {
    playback.push(
      { label: t('files.copyLink'), icon: '🔗', disabled: entry.locked, action: () => copyLink(entry) },
      {
        label: t('files.externalPlayer'),
        icon: '🎬',
        disabled: entry.locked,
        // Second level: which player. Detection happens in the main process.
        children: playerMenuItems(players, (player) => playExternal(entry, player.path)),
      },
    )
  }

  // Metadata is only meaningful for a container, and only once the key check
  // has passed — a locked entry cannot be read at all. Folders are excluded
  // even though their names are encrypted too: a folder is not a container and
  // has no body, so there is nothing inside it to describe.
  const inspect = []
  if (!entry.isDir && entry.encrypted && !entry.locked) {
    inspect.push({
      label: t('meta.action'),
      icon: '🏷️',
      action: () => openMetadata(entry),
    })
  }

  const destroy = [{ label: t('common.delete'), icon: '🗑️', danger: true, action: () => openDelete(entry) }]

  return grouped([file, playback, inspect, destroy])
}

/**
 * Show what a container says about itself.
 *
 * The session is opened just long enough to read the block: the password stays
 * in the main process, and the block sits inside the encrypted region, so there
 * is nothing to read without one. Closing straight after keeps a decrypted
 * block cache from outliving a dialog that may never be reopened.
 */
async function openMetadata(entry) {
  meta.show = true
  meta.loading = true
  meta.error = ''
  meta.info = null

  let id = ''
  try {
    const opened = await window.ske.local.play({ path: entry.path, name: entry.name })
    id = opened.id
    meta.info = await window.ske.media.metadata(id)
  } catch (err) {
    meta.error = err?.message || String(err)
  } finally {
    meta.loading = false
    if (id) await window.ske.media.close(id).catch(() => {})
  }
}

/**
 * Copy the URL of a decrypted stream.
 *
 * Only useful while the session behind it stays open: the main side keeps it
 * and closes the previous one, while quitting the app or copying another entry
 * ends it.
 */
async function copyLink(entry) {
  try {
    await copyEntryLink({ mode: 'local', path: entry.path, name: entry.name })
    toast(t('files.linkCopied'), 'ok')
  } catch (err) {
    toast(err.message, 'error')
  }
}

/**
 * Hand the stream to mpv/VLC/PotPlayer — what the copied link exists for.
 *
 * The session stays open while the player reads it; launching another one
 * closes this, and quitting the app ends both.
 */
async function playExternal(entry, exe = '') {
  try {
    const res = await openEntryExternally(
      { mode: 'local', path: entry.path, name: entry.name },
      exe,
    )
    toast(t('files.openedWith', { player: res.player || t('files.externalPlayer') }), 'ok')
  } catch (err) {
    toast(err.message, 'error')
  }
}

async function openMenu(event, entry) {
  if (entry && selectMode.value) {
    // Right-click outside the marks targets that row alone; inside them the
    // batch is kept so the menu can act on the whole selection.
    if (!selected.has(entry.path)) {
      selected.clear()
      selected.add(entry.path)
      anchor.value = entry.path
    }
  } else if (!selectMode.value) {
    // Outside picking mode a right-click is a single-entry gesture.
    clearSelection()
  }

  // Which players exist is a main-process question (it caches the detection),
  // so the menu is built after that round trip — a few milliseconds.
  const players = entry ? await listExternalPlayers() : []
  const items = buildMenu(entry, players)
  // Dividers are shorter than rows, and a menu clamped as if they were rows
  // would stop short of the window edge.
  const height =
    items.reduce(
      (total, item) => total + (item.separator ? MENU_SEPARATOR_HEIGHT : MENU_ITEM_HEIGHT),
      0,
    ) + MENU_PADDING

  menu.x = Math.max(8, Math.min(event.clientX, window.innerWidth - MENU_WIDTH - 8))
  menu.y = Math.max(8, Math.min(event.clientY, window.innerHeight - height - 8))
  menu.items = items
  menu.show = true
}

// ── Dialogs ──
const mkdir = reactive({ show: false, busy: false, error: '' })
const rename = reactive({ show: false, target: null, busy: false, error: '' })
const removal = reactive({ show: false, targets: [], busy: false, error: '' })

const removalDescription = computed(() => {
  const targets = removal.targets
  if (!targets.length) return ''
  if (targets.length === 1) return t('local.removeOne', { name: targets[0].name })
  return t('local.removeMany', { count: targets.length })
})

function openMkdir() {
  mkdir.error = ''
  mkdir.show = true
}

async function submitMkdir({ text, checked }) {
  mkdir.busy = true
  mkdir.error = ''
  try {
    await makeFolder(local.path, text, checked)
    mkdir.show = false
    toast(t('files.created', { name: text }), 'ok')
  } catch (err) {
    mkdir.error = err.message
  } finally {
    mkdir.busy = false
  }
}

function openRename(entry) {
  rename.target = entry
  rename.error = ''
  rename.show = true
}

async function submitRename({ text }) {
  const target = rename.target
  if (!target) return
  if (text === target.name) {
    rename.show = false
    return
  }

  rename.busy = true
  rename.error = ''
  try {
    await renameEntry(target.path, text)
    rename.show = false
    toast(t('files.renamed', { name: text }), 'ok')
  } catch (err) {
    rename.error = err.message
  } finally {
    rename.busy = false
  }
}

function openDelete(entry) {
  openDeleteMany([entry])
}

function openDeleteMany(entries) {
  if (!entries.length) return
  removal.targets = [...entries]
  removal.error = ''
  removal.show = true
}

function openDeleteSelected() {
  openDeleteMany(selectedEntries.value)
}

async function submitDelete() {
  const targets = [...removal.targets]
  if (!targets.length) return

  removal.busy = true
  removal.error = ''
  try {
    // One failed path must not abandon the rest, so the batch reports what
    // fell over only after every entry has been attempted.
    const failed = await removeEntries(targets.map((target) => target.path))

    if (failed.length === targets.length) {
      removal.error = failed[0].error
      return
    }

    removal.show = false
    exitSelectMode()

    if (failed.length) {
      toast(t('files.removeFailed', { count: failed.length, error: failed[0].error }), 'error')
      return
    }
    toast(
      targets.length === 1
        ? t('files.removedOne', { name: targets[0].name })
        : t('files.removedMany', { count: targets.length }),
      'ok',
    )
  } catch (err) {
    removal.error = err.message
  } finally {
    removal.busy = false
  }
}

/**
 * Every entry carries its state: a local folder can hold containers next to
 * files the user dropped in by hand, and only the containers need the password.
 */
function tagLabel(entry) {
  if (entry.locked) return t('browse.tagLocked')
  return entry.encrypted ? t('browse.tagEncrypted') : t('browse.tagPlain')
}

function tagClass(entry) {
  if (entry.locked) return 'warn'
  return entry.encrypted ? 'enc' : 'plain'
}

/** Emoji marks for every kind except images, which draw `IconImage` instead. */
function glyph(entry) {
  if (entry.locked) return '🔒'
  if (entry.isDir) return '📁'
  if (entry.kind === 'video') return '🎬'
  if (entry.kind === 'audio') return '🎵'
  return '📄'
}
</script>

<style scoped>
.local {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.gate {
  flex: 1;
  display: grid;
  place-items: center;
  padding: 40px;
}

.gate-card {
  width: 380px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 26px 26px 22px;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
}

.gate-card h2 {
  font-size: 15px;
}

.gate-card p {
  margin: 0 0 4px;
  font-size: 12px;
  line-height: 1.7;
  color: var(--muted);
}

/* Which config is being unlocked: the password belongs to this folder. */
.gate-lib {
  margin-bottom: -2px;
}

/* Adding another config from the gate: same width as the unlock button. */
.gate-card .ghost {
  width: 100%;
}

.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 24px;
  border-bottom: 1px solid var(--line-soft);
  flex: 0 0 auto;
}

.crumbs {
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
  overflow: hidden;
}

.crumb {
  padding: 4px 7px;
  font-size: 12.5px;
  color: var(--text-dim);
  border-radius: 6px;
  white-space: nowrap;
}

.crumb:hover:not(:disabled) {
  background: var(--panel);
  color: var(--text);
}

.crumb:disabled {
  color: var(--text);
  opacity: 1;
  cursor: default;
  font-weight: 600;
}

.sep {
  color: var(--line);
  font-size: 11px;
}

.muted {
  font-size: 12px;
  color: var(--muted);
}

.tools {
  display: flex;
  gap: 8px;
  flex: 0 0 auto;
}

/* The picking toggle stays lit while the mode is on, so a click that no longer
   opens files has a visible reason. */
.tools > .on {
  background: var(--accent-soft);
  border-color: color-mix(in srgb, var(--accent) 40%, transparent);
  color: var(--accent-strong);
}

.sm {
  padding: 5px 10px;
  font-size: 12px;
}

/* The root switcher sits between `.sm` buttons: same height, same weight. */
.root-select {
  width: auto;
  max-width: 170px;
  height: 28px;
  padding: 0 8px;
  font-size: 12px;
}

.sel-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin: 10px 24px 0;
  padding: 7px 12px;
  background: var(--accent-soft);
  border: 1px solid color-mix(in srgb, var(--accent) 40%, transparent);
  border-radius: var(--radius-sm);
  flex: 0 0 auto;
}

.sel-count {
  font-size: 12px;
  color: var(--text);
  font-variant-numeric: tabular-nums;
}

.sel-actions {
  display: flex;
  gap: 8px;
}

.body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 16px 24px 28px;
  display: flex;
  flex-direction: column;
}

.centre {
  flex: 1;
  display: grid;
  place-items: center;
}

.spinner {
  width: 18px;
  height: 18px;
  border: 2px solid var(--line);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: spin 0.7s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

/* Same control as the cloud library's toolbar. */
.segmented {
  display: flex;
  border: 1px solid var(--line);
  border-radius: 7px;
  overflow: hidden;
}

.segmented button {
  padding: 5px 10px;
  font-size: 12px;
  color: var(--muted);
  border-radius: 0;
}

.segmented button.on {
  background: var(--accent-soft);
  color: var(--accent-strong);
}

/* Same tile metrics as the cloud library: a 150 px floor so names stay legible
   at any window width, and a tight gap that belongs to the artwork, not the row. */
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 10px;
  align-content: start;
}

.tile {
  position: relative;
  display: flex;
  flex-direction: column;
  /* Chromium's UA stylesheet centres a <button>'s contents, so flex items never
     stretch. The artwork box has only absolutely positioned children and thus no
     content width — without this its width (and the square) collapses to 0. */
  align-items: stretch;
  gap: 8px;
  padding: 8px;
  border: 1px solid transparent;
  border-radius: var(--radius);
  text-align: left;
  transition: background 0.15s ease, border-color 0.15s ease, transform 0.18s ease,
    box-shadow 0.18s ease;
}

.tile:hover {
  background: var(--panel);
  border-color: var(--line);
  transform: translateY(-2px);
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.18);
}

/* A marked tile reads through its frame: the artwork already fills the box, so
   a tinted background alone would be invisible in the grid. */
.tile.selected {
  background: var(--accent-soft);
  border-color: var(--accent);
}

.tile.selected:hover {
  border-color: var(--accent);
}

.art {
  position: relative;
  /* Definite width + aspect ratio: the glyph is absolutely positioned, so the
     box has no in-flow content to derive a size from. */
  width: 100%;
  aspect-ratio: 1;
  border-radius: 8px;
  background: var(--bg-elevated);
  border: 1px solid var(--line-soft);
  overflow: hidden;
}

.art .glyph {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  width: auto;
  font-size: 26px;
  opacity: 0.55;
}

.art .badge {
  position: absolute;
  pointer-events: none;
}

/* Picking mode: the checkbox is in flow for rows and pinned to the artwork
   here, so it never changes the size of the tile. */
.art .check {
  position: absolute;
  top: 6px;
  left: 6px;
  z-index: 1;
  background: rgba(0, 0, 0, 0.4);
  border-color: rgba(255, 255, 255, 0.55);
}

/* Play ring: a video tile reads as video before anything is opened. */
.play-badge {
  position: absolute;
  top: 50%;
  left: 50%;
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  padding-left: 3px;
  font-size: 13px;
  color: #fff;
  background: rgba(0, 0, 0, 0.5);
  border: 1px solid rgba(255, 255, 255, 0.35);
  border-radius: 50%;
  backdrop-filter: blur(4px);
  transform: translate(-50%, -50%);
  pointer-events: none;
}

.tile-tag {
  top: 6px;
  right: 6px;
  padding: 2px 5px;
  font-size: 10px;
  line-height: 1.2;
}

.size-badge {
  right: 6px;
  bottom: 6px;
}

/* Two lines of name, like the cloud tile: the artwork carries the metadata, so
   the name never has to shrink to a single unreadable line. */
.label {
  font-size: 12.5px;
  line-height: 1.35;
  color: var(--text);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-all;
}

.rows {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.row-item {
  display: flex;
  align-items: center;
  gap: 11px;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  text-align: left;
  width: 100%;
  transition: background 0.14s ease, box-shadow 0.16s ease;
}

.row-item:hover {
  background: var(--panel);
}

/* Marked rows keep a left rail so a selection stays readable even in the
   light theme, where the tint alone is very faint. */
.row-item.selected,
.row-item.selected:hover {
  background: var(--accent-soft);
  box-shadow: inset 2px 0 0 var(--accent);
}

/* Picking mode adds a checkbox box in front of the glyph; it is drawn empty
   until marked, so the row height never changes when the mode flips. */
.check {
  display: grid;
  place-items: center;
  width: 15px;
  height: 15px;
  flex: 0 0 15px;
  border: 1px solid var(--line-strong);
  border-radius: 4px;
  font-size: 10px;
  line-height: 1;
  color: transparent;
}

.row-item.selected .check {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}

.glyph {
  font-size: 15px;
  width: 20px;
  text-align: center;
}

.name {
  flex: 1;
  font-size: 12.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.size {
  font-size: 11.5px;
  color: var(--muted);
  width: 76px;
  text-align: right;
  flex: 0 0 76px;
}

</style>
