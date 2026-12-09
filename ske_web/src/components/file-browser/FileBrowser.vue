<template>
  <div class="file-browser" @contextmenu.capture.prevent="handleBrowserContextMenu">
    <input
      v-if="isRemote"
      ref="uploadInput"
      type="file"
      multiple
      class="hidden-file-input"
      @change="handleUploadSelect"
    />

    <FileGrid
      :items="items"
      :loading="loading"
      :error="error"
      :view="viewMode"
      :mode="props.mode"
      :parent-path="getRoutePath()"
      @click="handleClick"
      @retry="loadCurrentPath"
      @contextmenu="openMenu"
    />

    <button
      v-if="isRemote"
      class="upload-fab"
      :style="uploadFabBottom"
      :disabled="upload.loading"
      @click="openUploadPicker"
      :title="t('browser.upload')"
    >
      📤
    </button>

    <!-- Single toggle: shows the view it switches TO. -->
    <button
      class="view-fab"
      :title="viewMode === 'grid' ? t('browser.toListView') : t('browser.toGridView')"
      @click="viewMode = viewMode === 'grid' ? 'list' : 'grid'"
    >
      {{ viewMode === 'grid' ? '☰' : '▦' }}
    </button>

    <button
      class="refresh-fab"
      :class="{ spinning: loading }"
      @click="() => loadCurrentPath(false, true)"
      :title="t('browser.refresh')"
    >
      🔄
    </button>

    <!-- Context Menu -->
    <Teleport to="body">
      <Transition name="ctx-pop">        <div
          v-if="menu.show"
          class="ctx-menu glass-card"
          :style="{ left: menu.x + 'px', top: menu.y + 'px' }"
          @click.stop
        >
          <div v-if="!menu.item" class="ctx-item" @click="startNewFolder">
            <span>📁</span> {{ t('browser.newFolder') }}
          </div>
          <div
            v-if="menu.item && !menu.item.is_dir && isRemote"
            class="ctx-item"
            @click="startDownload"
          >
            <span>⬇️</span> {{ t('common.download') }}
          </div>
          <div v-if="menu.item" class="ctx-item" @click="startRename">
            <span>✏️</span> {{ t('browser.rename') }}
          </div>
          <!-- Local entries are picked `File` handles with no remote path to
               move between, so the action only exists for a cloud account. -->
          <div v-if="menu.item && isRemote" class="ctx-item" @click="startMove">
            <span>📦</span> {{ t('browser.move') }}
          </div>
          <!-- Only a container has anything stored inside to look at. -->
          <div
            v-if="menu.item && !menu.item.is_dir && isContainer(menu.item)"
            class="ctx-item"
            @click="showMetadata"
          >
            <span>🏷️</span> {{ t('meta.action') }}
          </div>
          <div v-if="menu.item" class="ctx-item ctx-danger" @click="confirmDelete">
            <span>🗑️</span> {{ t('common.delete') }}
          </div>
        </div>
      </Transition>
    </Teleport>

    <MetadataDialog
      :visible="metaVisible"
      :info="metaPanel.info.value"
      :loading="metaPanel.loading.value"
      :error="metaPanel.error.value"
      @close="metaVisible = false"
    />

    <!-- New Folder Dialog -->
    <n-modal v-model:show="mkdir.show" preset="card" :title="t('browser.newFolder')" class="ske-modal" style="max-width: 380px;">
      <n-input
        v-model:value="mkdir.name"
        :placeholder="t('browser.folderNamePlaceholder')"
        @keyup.enter="doMkdir"
        :input-props="{ autocomplete: 'off' }"
      />
      <div class="modal-option">
        <n-checkbox v-model:checked="mkdir.encrypt">
          {{ t('browser.encrypt') }}
        </n-checkbox>
      </div>
      <template #action>
        <div class="modal-actions">
          <n-button class="modal-btn" quaternary @click="mkdir.show = false">{{ t('common.cancel') }}</n-button>
          <n-button class="modal-btn" type="primary" :loading="mkdir.loading" @click="doMkdir">{{ t('common.create') }}</n-button>
        </div>
      </template>
    </n-modal>

    <!-- Upload Dialog -->
    <n-modal v-model:show="upload.show" preset="card" :title="t('browser.upload')" class="ske-modal" style="max-width: 440px;">
      <p class="modal-desc">{{ t('browser.selectedCount', { count: upload.files.length }) }}</p>
      <div v-if="upload.files.length" class="upload-file-list">
        <div
          v-for="file in upload.files"
          :key="file.name + '-' + file.lastModified + '-' + file.size"
          class="upload-file-item"
        >
          <span class="upload-file-name">{{ file.name }}</span>
          <span class="upload-file-size">{{ formatFileSize(file.size) }}</span>
        </div>
      </div>
      <div class="modal-option">
        <n-checkbox v-model:checked="upload.encrypt">
          {{ t('browser.encryptUpload') }}
        </n-checkbox>
      </div>
      <p v-if="upload.progressText" class="upload-progress">{{ upload.progressText }}</p>
      <!-- Two halves on one track: the pale part is what the server has taken
           delivery of, the solid part is what it has written to the cloud. -->
      <div v-if="upload.loading" class="upload-track">
        <div class="upload-fill sent" :style="{ width: `${uploadSent}%` }"></div>
        <div class="upload-fill stored" :style="{ width: `${uploadStored}%` }"></div>
        <div v-if="uploadWaiting" class="upload-sweep"></div>
      </div>
      <p v-if="upload.loading" class="upload-stage">{{ uploadStage }}</p>
      <template #action>
        <div class="modal-actions">
          <n-button class="modal-btn" quaternary :disabled="upload.loading" @click="resetUpload">{{ t('common.cancel') }}</n-button>
          <n-button class="modal-btn" type="primary" :loading="upload.loading" @click="doUpload">{{ t('common.upload') }}</n-button>
        </div>
      </template>
    </n-modal>

    <!-- Rename Dialog -->
    <n-modal v-model:show="rename.show" preset="card" :title="t('browser.rename')" class="ske-modal" style="max-width: 380px;">
      <n-input
        v-model:value="rename.newName"
        :placeholder="t('browser.newNamePlaceholder')"
        @keyup.enter="doRename"
        :input-props="{ autocomplete: 'off' }"
      />
      <template #action>
        <div class="modal-actions">
          <n-button class="modal-btn" quaternary @click="rename.show = false">{{ t('common.cancel') }}</n-button>
          <n-button class="modal-btn" type="primary" :loading="rename.loading" @click="doRename">{{ t('common.confirm') }}</n-button>
        </div>
      </template>
    </n-modal>

    <!-- Move To Folder -->
    <n-modal v-model:show="move.show" preset="card" :title="t('browser.moveTitle')" class="ske-modal" style="max-width: 440px;">
      <p class="modal-desc">{{ t('browser.moveDesc') }}</p>
      <div class="move-path-row">
        <n-button class="move-up" size="small" quaternary :disabled="move.loading || move.path === '/'" @click="moveUp">
          {{ t('browser.moveUp') }}
        </n-button>
        <span class="move-path" :title="movePathLabel">{{ movePathLabel }}</span>
      </div>
      <div class="move-folders">
        <p v-if="!move.loading && !move.folders.length" class="modal-desc move-empty">
          {{ t('browser.moveEmpty') }}
        </p>
        <button
          v-for="folder in move.folders"
          :key="folder.path"
          class="move-folder"
          type="button"
          :disabled="move.loading || move.busy"
          @click="enterMoveFolder(folder)"
        >
          <span class="move-folder-icon">📁</span>
          <span class="move-folder-name">{{ folder.name }}</span>
        </button>
      </div>
      <p v-if="moveBlocked" class="move-blocked">{{ moveBlocked }}</p>
      <p v-if="move.error" class="move-error">{{ move.error }}</p>
      <template #action>
        <div class="modal-actions">
          <n-button class="modal-btn" quaternary :disabled="move.busy" @click="move.show = false">{{ t('common.cancel') }}</n-button>
          <n-button
            class="modal-btn"
            type="primary"
            :loading="move.busy"
            :disabled="move.loading || !!moveBlocked"
            @click="doMove"
          >
            {{ t('browser.moveHere') }}
          </n-button>
        </div>
      </template>
    </n-modal>

    <!-- Delete Confirm -->
    <n-modal v-model:show="del.show" preset="card" :title="t('browser.confirmDeleteTitle')" class="ske-modal" style="max-width: 380px;">
      <p class="modal-desc">{{ t('browser.confirmDeleteBody', { name: del.item?.decName }) }}</p>
      <template #action>
        <div class="modal-actions">
          <n-button class="modal-btn" quaternary @click="del.show = false">{{ t('common.cancel') }}</n-button>
          <n-button class="modal-btn" type="error" :loading="del.loading" @click="doDelete">{{ t('common.delete') }}</n-button>
        </div>
      </template>
    </n-modal>
  </div>
</template>

<script setup>
import { ref, reactive, computed, watch, onMounted, onUnmounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import FileGrid from './FileGrid.vue'
import { getNameKeyFromSession, getPasswordFromSession, decryptName, encryptName, encryptFileContent } from '../../composables/useCrypto.js'
import { globalState } from '../../composables/useGlobalState.js'
import { getFileType, getTypeFromMime } from '../../composables/useFileDetection.js'
import { renameItem, deleteItems, moveItems, makeDir, getFileInfo, uploadFile as uploadRemoteFile } from '../../composables/useRemoteStorage.js'
import { useFabManager, FAB_BASE_DESKTOP, FAB_BASE_MOBILE, FAB_SIZE, FAB_GAP } from '../../composables/useFabManager.js'
import { useDownloadManager } from '../../composables/useDownloadManager.js'
import { buildDecryptProxyUrl, isEncryptedFileName, toDownloadUrl } from '../../composables/useFileDownload.js'
import { useMetadata, guessMimeFromName } from '../../composables/useMetadata.js'
import MetadataDialog from '../common/MetadataDialog.vue'

const props = defineProps({
  mode: { type: String, required: true },
  listFn: { type: Function },
  localState: { type: Object },
})

/** Any non-local mode is a remote provider (AList or OpenList). */
const isRemote = computed(() => props.mode !== 'local')

const route = useRoute()
const router = useRouter()
const { t, locale } = useI18n()
const { register: registerFab, unregister: unregisterFab, getOrder } = useFabManager()
const { addTask: addDownloadTask } = useDownloadManager()

const items = ref([])
const loading = ref(false)
const error = ref('')

// Grid is the default: thumbnails are the point of the view, and the choice is
// remembered per browser.
const VIEW_KEY = 'ske_file_view'
const viewMode = ref(localStorage.getItem(VIEW_KEY) === 'list' ? 'list' : 'grid')
watch(viewMode, (value) => localStorage.setItem(VIEW_KEY, value))
const uploadInput = ref(null)
const uploadFabBottom = computed(() => {
  const order = getOrder('upload')
  return {
    '--fab-bottom': `${FAB_BASE_DESKTOP + order * (FAB_SIZE + FAB_GAP)}px`,
    '--fab-bottom-mobile': `${FAB_BASE_MOBILE + order * (FAB_SIZE + FAB_GAP)}px`,
  }
})

// ── Context Menu ──
const menu = reactive({ show: false, x: 0, y: 0, item: null })

// The metadata panel: `info` is null until the read finishes, and stays null
// when the container carries no block (a valid answer, not an error).
const metaPanel = useMetadata()
const metaVisible = ref(false)

function openMenu(e, item) {
  const pad = 8
  const menuWidth = 160
  const menuHeight = 220
  let x = e.clientX
  let y = e.clientY
  if (x + menuWidth > window.innerWidth) x = window.innerWidth - menuWidth - pad
  if (y + menuHeight > window.innerHeight) y = window.innerHeight - menuHeight - pad
  menu.x = x
  menu.y = y
  menu.item = item
  menu.show = true
}

function openBlankMenu(e) {
  if (e.target.closest('.file-card') || e.target.closest('.ctx-menu')) return
  openMenu(e, null)
}

function handleBrowserContextMenu(e) {
  if (e.target.closest('.file-card')) return
  openBlankMenu(e)
}

function closeMenu() {
  menu.show = false
}

function onDocClick() {
  closeMenu()
}

onMounted(() => {
  document.addEventListener('click', onDocClick)
  registerFab('refresh', 0)
  registerFab('view', 1)
  if (isRemote.value) registerFab('upload', 2)
})
onUnmounted(() => {
  document.removeEventListener('click', onDocClick)
  unregisterFab('upload')
  unregisterFab('view')
  unregisterFab('refresh')
})

// ── New Folder ──
const mkdir = reactive({ show: false, name: '', encrypt: true, loading: false })

function startNewFolder() {
  mkdir.name = ''
  mkdir.encrypt = true
  mkdir.show = true
  closeMenu()
}

async function doMkdir() {
  const folderName = mkdir.name.trim()
  if (!folderName) return
  mkdir.loading = true
  try {
    const nameKey = await getNameKeyFromSession()
    const path = getRoutePath()

    if (isRemote.value) {
      const targetName = (mkdir.encrypt && nameKey)
        ? await encryptName(folderName, nameKey)
        : folderName
      await makeDir(joinPath(path, targetName))
    }

    mkdir.show = false
    await loadCurrentPath(false, true)
  } catch (err) {
    error.value = err.message || t('errors.mkdirFailed')
  } finally {
    mkdir.loading = false
  }
}

// ── Upload ──
const upload = reactive({
  show: false,
  files: [],
  encrypt: true,
  loading: false,
  progressText: '',
  /** `{ sent, stored, phase }` from the upload, all ratios in 0..1. */
  progress: { sent: 0, stored: null, phase: 'uploading' },
})

/** Delivered to the server — the pale half of the bar. */
const uploadSent = computed(() => Math.round((upload.progress?.sent || 0) * 100))
/** Written through to the storage backend — the solid half. */
const uploadStored = computed(() => {
  const stored = upload.progress?.stored
  return stored === null || stored === undefined ? 0 : Math.round(stored * 100)
})
/** Delivered, but the server has not said how far the cloud write got. */
const uploadWaiting = computed(
  () => upload.loading && upload.progress?.phase === 'storing' && upload.progress?.stored == null,
)
const uploadStage = computed(() => {
  if (upload.progress?.phase === 'storing') {
    return upload.progress.stored == null
      ? t('browser.uploadStoringPending')
      : t('browser.uploadStoring', { percent: uploadStored.value })
  }
  return t('browser.uploadSent', { percent: uploadSent.value })
})

function openUploadPicker() {
  if (upload.loading) return
  uploadInput.value?.click()
}

function handleUploadSelect(event) {
  const selected = Array.from(event.target.files || [])
  if (!selected.length) return
  upload.files = selected
  upload.encrypt = true
  upload.progressText = t('browser.selectedCount', { count: selected.length })
  upload.show = true
  event.target.value = ''
}

function resetUpload(force = false) {
  if (upload.loading && !force) return
  upload.show = false
  upload.files = []
  upload.encrypt = true
  upload.progressText = ''
  upload.progress = { sent: 0, stored: null, phase: 'uploading' }
}

async function doUpload() {
  if (!upload.files.length) return
  upload.loading = true
  error.value = ''

  try {
    const path = getRoutePath()
    const nameKey = await getNameKeyFromSession()
    const password = getPasswordFromSession()

    if (upload.encrypt && (!nameKey || !password)) {
      throw new Error(t('errors.missingMasterPasswordUpload'))
    }

    for (let i = 0; i < upload.files.length; i++) {
      const sourceFile = upload.files[i]
      const label = t('browser.uploading', {
        current: i + 1,
        total: upload.files.length,
        name: sourceFile.name,
      })
      upload.progressText = label
      upload.progress = { sent: 0, stored: null, phase: 'uploading' }

      let targetName = sourceFile.name
      let fileToUpload = sourceFile

      if (upload.encrypt) {
        targetName = `${await encryptName(sourceFile.name, nameKey)}.ske`
        const encryptedBlob = await encryptFileContent(sourceFile, password)
        fileToUpload = new File([encryptedBlob], targetName, {
          type: 'application/octet-stream',
          lastModified: sourceFile.lastModified,
        })
      }

      // `true` = let the server write through a background task, which is the
      // only way it can report how far the cloud upload got.
      await uploadRemoteFile(joinPath(path, targetName), fileToUpload, true, {
        onProgress: (progress) => {
          upload.progress = progress
        },
      })
    }

    resetUpload(true)
    await loadCurrentPath(false, true)
  } catch (err) {
    error.value = err.message || t('errors.uploadFailed')
  } finally {
    upload.loading = false
  }
}

// ── Rename ──
const rename = reactive({ show: false, newName: '', loading: false })

function startRename() {
  rename.newName = menu.item?.decName || ''
  rename.show = true
  closeMenu()
}

/** A container is the only thing with a metadata block to show. */
function isContainer(item) {
  if (!item) return false
  return !!item.encrypted || isEncryptedFileName(item.encName || item.name || '')
}

/**
 * Show what a container says about itself.
 *
 * The block is inside the encrypted region, so the bytes have to be the
 * container's own. Entries in this list carry no URL — one is resolved per
 * action, exactly like download — and the URL that comes back is the storage's,
 * still encrypted. Feeding the decrypt proxy URL here would return plaintext,
 * which no longer contains the block.
 */
async function showMetadata() {
  const item = menu.item
  if (!item) return
  closeMenu()
  metaPanel.reset()
  metaVisible.value = true

  const facts = {
    name: item.decName || item.name || item.encName || '',
    size: item.size || 0,
    // Entries carry no media type; derive it from the name the list shows, so
    // the "current" section still has something to say.
    mime: item.mime || guessMimeFromName(item.decName || item.name || ''),
    noKeyMessage: t('meta.noKey'),
  }

  // A local entry is a picked `File`, which already is the container.
  if (!isRemote.value && item.file) {
    metaPanel.read({ file: item.file }, facts)
    return
  }

  try {
    const absPath = joinPath(getRoutePath(), item.encName || item.name)
    const info = await getFileInfo(absPath)
    if (!info.url) throw new Error(t('errors.noFileUrl'))
    metaPanel.read({ url: info.url, isLocal: !isRemote.value }, facts)
  } catch (err) {
    // The panel reports the failure; nothing else here can proceed without a URL.
    metaPanel.error.value = err?.message || String(err)
  }
}

async function doRename() {
  if (!rename.newName.trim() || !menu.item) return
  rename.loading = true
  try {
    const nameKey = await getNameKeyFromSession()
    const path = getRoutePath()

    if (isRemote.value && nameKey) {
      const encNew = await encryptName(rename.newName.trim(), nameKey)
      const hasSke = menu.item.encName.endsWith('.ske')
      const finalName = hasSke ? encNew + '.ske' : encNew
      await renameItem(path + '/' + menu.item.encName, finalName)
    }

    rename.show = false
    await loadCurrentPath(false, true)
  } catch (err) {
    error.value = err.message || t('errors.renameFailed')
  } finally {
    rename.loading = false
  }
}

// ── Move ──
const move = reactive({
  show: false,
  item: null,
  /** The folder the entry came from, as an encrypted path. */
  from: '/',
  /** The folder currently shown in the picker, also encrypted. */
  path: '/',
  crumbs: [],
  folders: [],
  loading: false,
  busy: false,
  error: '',
})

const movePathLabel = computed(
  () => move.crumbs.map((crumb) => crumb.label).join(' / ') || '/',
)

/**
 * Why the folder on screen cannot be the destination, or `''` when it can.
 *
 * The paths are the *encrypted* ones the API sees, so comparing them is exact:
 * a plaintext name comparison would miss two entries whose tokens differ.
 */
const moveBlocked = computed(() => {
  if (!move.item) return ''
  if (move.path === move.from) return t('browser.moveSameFolder')
  if (!move.item.is_dir) return ''
  const sourcePath = joinPath(move.from, move.item.encName)
  if (move.path === sourcePath || move.path.startsWith(`${sourcePath}/`)) {
    return t('browser.moveIntoItself')
  }
  return ''
})

/** Root-to-folder trail for the browse path the dialog opened in. */
function currentCrumbs(path) {
  const segments = String(path).split('/').filter(Boolean)
  const labels = globalState.decryptedSegments || []
  const crumbs = [{ label: t('topbar.root'), path: '/' }]
  let acc = ''
  segments.forEach((segment, index) => {
    acc += `/${segment}`
    crumbs.push({ label: labels[index] || segment, path: acc })
  })
  return crumbs
}

/** List one folder of the destination tree, folders only. */
async function loadMoveFolder(path, crumbs) {
  move.loading = true
  move.error = ''
  try {
    const res = await props.listFn(path, false)
    const nameKey = await getNameKeyFromSession()
    const folders = []
    for (const entry of res.content || []) {
      if (!entry.is_dir) continue
      const encName = entry.name
      const label = nameKey ? (await decryptName(encName, nameKey)) || encName : encName
      folders.push({ name: label, encName, path: joinPath(path, encName) })
    }
    folders.sort((a, b) => a.name.localeCompare(b.name, locale.value))
    move.path = path
    move.crumbs = crumbs
    move.folders = folders
  } catch (err) {
    // Keep the dialog open: the list is empty, but "up" and a retry still work.
    move.folders = []
    move.error = err?.message || t('errors.readFolderFailed')
  } finally {
    move.loading = false
  }
}

function startMove() {
  const item = menu.item
  closeMenu()
  if (!item || !isRemote.value) return
  const from = getRoutePath()
  move.item = item
  move.from = from
  move.error = ''
  move.show = true
  loadMoveFolder(from, currentCrumbs(from))
}

function moveUp() {
  if (move.loading) return
  const parent = move.crumbs[move.crumbs.length - 2]
  if (!parent) return
  loadMoveFolder(parent.path, move.crumbs.slice(0, -1))
}

function enterMoveFolder(folder) {
  if (move.loading || move.busy) return
  loadMoveFolder(folder.path, [...move.crumbs, { label: folder.name, path: folder.path }])
}

async function doMove() {
  if (!move.item || moveBlocked.value) return
  move.busy = true
  move.error = ''
  try {
    // The leaf is the stored name from the listing: a move must not re-encrypt
    // it, or the file would come back under a token nothing points at.
    await moveItems(move.from, [move.item.encName], move.path)
    // The server's directory cache for the destination predates the move;
    // force a re-scan now so opening it later shows the file that just arrived.
    try {
      await props.listFn?.(move.path, true)
    } catch {
      // The move itself succeeded; the stale listing is a cosmetic problem.
    }
    move.show = false
    await loadCurrentPath(false, true)
  } catch (err) {
    move.error = err?.message || t('errors.moveFailed')
  } finally {
    move.busy = false
  }
}

// ── Delete ──
const del = reactive({ show: false, item: null, loading: false })

function confirmDelete() {
  del.item = menu.item
  del.show = true
  closeMenu()
}

async function doDelete() {
  if (!del.item) return
  del.loading = true
  try {
    const path = getRoutePath()
    if (isRemote.value) {
      await deleteItems(path, [del.item.encName])
    }
    del.show = false
    await loadCurrentPath(false, true)
  } catch (err) {
    error.value = err.message || t('errors.deleteFailed')
  } finally {
    del.loading = false
  }
}

// ── Download ──
async function startDownload() {
  const item = menu.item
  if (!item || item.is_dir) return
  closeMenu()

  try {
    const absPath = joinPath(getRoutePath(), item.encName)
    const info = await getFileInfo(absPath)
    if (!info.url) throw new Error(t('errors.noDownloadUrl'))

    if (isEncryptedFileName(item.encName)) {
      // Decrypt through the Service Worker so the user gets the plaintext file.
      addDownloadTask({
        url: toDownloadUrl(buildDecryptProxyUrl(info.url, info.size)),
        name: item.decName,
        total: 0,
      })
      return
    }

    addDownloadTask({
      url: info.url,
      name: item.decName,
      total: info.size || item.size || 0,
    })
  } catch (err) {
    error.value = err.message || t('errors.downloadFailed')
  }
}

// ── Route helpers ──
function getRoutePath() {
  const p = route.params.path
  if (props.mode === 'local') {
    // Local paths are stored WITHOUT a leading slash (they are relative to the
    // selected folder and matched against webkitRelativePath).
    return Array.isArray(p) ? p.join('/') : (p || '')
  }
  if (!p) return '/'
  return '/' + (Array.isArray(p) ? p.join('/') : p)
}

function joinPath(base, name) {
  return base === '/' ? '/' + name : base + '/' + name
}

function formatFileSize(size) {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  if (size < 1024 * 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`
  return `${(size / 1024 / 1024 / 1024).toFixed(1)} GB`
}

async function loadCurrentPath(_, refresh = false) {
  loading.value = true
  error.value = ''
  items.value = []

  try {
    const nameKey = await getNameKeyFromSession()
    const path = getRoutePath()

    let content = []

    if (isRemote.value) {
      const data = await props.listFn(path, refresh)
      content = (data.content || []).map((entry) => ({
        encName: entry.name,
        decName: entry.name,
        is_dir: entry.is_dir,
        size: entry.size,
        modified: entry.modified,
        // Preview URL straight from the listing, so a tile costs no fs/get.
        thumb: entry.thumb || '',
      }))
    } else {
      content = scanLocalFiles(path)
    }

    await Promise.all(
      content.map(async (item) => {
        let nameToDecrypt = item.encName
        if (nameToDecrypt.endsWith('.ske')) nameToDecrypt = nameToDecrypt.slice(0, -4)
        const result = nameKey ? await decryptName(nameToDecrypt, nameKey) : null
        if (result) item.decName = result
        // A name that decrypts proves the entry is encrypted. Folders carry no
        // .ske marker, so this is the only signal for them; files additionally
        // keep the marker even when their name happens to fail to decrypt.
        item.encrypted = !!result || item.encName.endsWith('.ske')
      })
    )

    content.sort((a, b) => {
      if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1
      return a.decName.localeCompare(b.decName, locale.value)
    })

    items.value = content

    const pathParts = path.split('/').filter(Boolean)
    if (nameKey && pathParts.length > 0) {
      const decSeg = await Promise.all(
        pathParts.map(async (seg) => {
          const result = await decryptName(seg, nameKey)
          return result || seg
        })
      )
      globalState.decryptedSegments = decSeg
    } else {
      globalState.decryptedSegments = pathParts
    }
  } catch (err) {
    error.value = err.message || t('errors.loadFailed')
  } finally {
    loading.value = false
  }
}

function scanLocalFiles(path) {
  if (!props.localState?.files) return []
  const prefix = path ? path + '/' : ''
  const contents = new Map()

  for (const f of props.localState.files) {
    if (!f.path.startsWith(prefix)) continue
    const relative = f.path.slice(prefix.length)
    const parts = relative.split('/')

    if (parts.length > 1) {
      const dirName = parts[0]
      if (!contents.has(dirName)) {
        contents.set(dirName, {
          encName: dirName,
          decName: dirName,
          path: prefix + dirName,
          is_dir: true,
          size: 0,
        })
      }
    } else {
      contents.set(f.name, {
        encName: f.name,
        decName: f.name,
        path: f.path,
        is_dir: false,
        size: 0,
      })
    }
  }

  return Array.from(contents.values())
}

/**
 * The media type a container reports about itself.
 *
 * The listing derives its type from the decrypted name, which is only a guess:
 * a container whose name lost its extension reads as "file" while the block it
 * stores still says video/audio/image. Asking costs one short range read of
 * the raw container, exactly like the desktop client's `probeKind`.
 *
 * `''` means "no answer" — an unreadable or metadata-less container keeps its
 * name-based verdict instead of being reported as something it might not be.
 */
async function probeStoredType(absPath) {
  try {
    let source
    if (isRemote.value) {
      const info = await getFileInfo(absPath)
      if (!info.url) return ''
      source = { url: info.url, isLocal: false }
    } else {
      source = { url: `/ske-local/${String(absPath).replace(/^\/+/, '')}`, isLocal: true }
    }
    // A fresh reader: this is a throwaway probe, not the metadata dialog.
    const probe = useMetadata()
    const result = await probe.read(source, { noKeyMessage: t('meta.noKey') })
    return getTypeFromMime(result?.meta?.mime || '')
  } catch {
    return ''
  }
}

async function handleClick(item) {
  const path = getRoutePath()

  if (item.is_dir) {
    if (isRemote.value) {
      const encPath = path === '/' ? '/' + item.encName : path + '/' + item.encName
      router.push('/browse' + encPath)
    } else {
      const newPath = item.path || (path ? path + '/' + item.encName : item.encName)
      router.push('/local/' + newPath.split('/').map(encodeURIComponent).join('/'))
    }
  } else {
    const filePath = isRemote.value
      ? (path === '/' ? '/' + item.encName : path + '/' + item.encName)
      : item.path

    let type = getFileType(item.decName)
    // A name that says nothing is not a verdict. Only a container can answer
    // (its metadata block is inside the ciphertext), so plain files keep
    // falling through as before.
    if (type === 'file' && item.encrypted) {
      const stored = await probeStoredType(filePath)
      if (stored) type = stored
    }

    if (isRemote.value) {
      if (type === 'video') router.push('/play' + filePath)
      else if (type === 'audio') router.push('/listen' + filePath)
      else if (type === 'image') router.push('/view' + filePath)
    } else {
      if (type === 'video') router.push('/play/local/' + encodeURIComponent(filePath))
      else if (type === 'audio') router.push('/listen/local/' + encodeURIComponent(filePath))
      else if (type === 'image') router.push('/view/local/' + encodeURIComponent(filePath))
    }
  }
}

watch(
  [() => route.params.path, () => props.localState?.files],
  () => loadCurrentPath(),
  { immediate: true },
)
</script>

<style scoped>
.file-browser {
  flex: 1;
  position: relative;
  min-height: 100%;
  /* The view switch now floats bottom-right, so the list needs its own top gap. */
  padding-top: 6px;
}

/* ── View switch ── */
/* Sits between the refresh and upload buttons in the bottom-right stack. */
.view-fab {
  bottom: 76px;
  /* ☰/▦ are text glyphs, not emoji — they inherit the text colour and would
     otherwise be near-invisible on the dark glass background. */
  color: #fff;
  /* Glyphs carry their own line box; without this they sit off-centre. */
  line-height: 1;
  padding: 0;
}

.hidden-file-input {
  display: none;
}

/* ── Floating Actions ── */
.upload-fab,
.refresh-fab,
.view-fab {
  position: fixed;
  z-index: 50;
  border: 1px solid var(--border-glass);
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  box-shadow: 0 4px 20px rgba(0, 0, 0, 0.3);
  transition: all 0.2s ease;
}

.upload-fab {
  right: 28px;
  bottom: var(--fab-bottom, 76px);
  width: 44px;
  height: 44px;
  border-radius: 50%;
  background: linear-gradient(135deg, rgba(139, 92, 246, 0.95), rgba(59, 130, 246, 0.92));
  color: #fff;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 18px;
}

.refresh-fab,
.view-fab {
  right: 28px;
  width: 44px;
  height: 44px;
  border-radius: 50%;
  background: var(--bg-card);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 18px;
}

.refresh-fab {
  bottom: 20px;
}

.upload-fab:hover,
.refresh-fab:hover,
.view-fab:hover {
  border-color: var(--border-glass-hover);
  box-shadow: 0 6px 28px rgba(0, 0, 0, 0.4);
  transform: translateY(-1px);
}

.upload-fab:active,
.refresh-fab:active,
.view-fab:active {
  transform: scale(0.97);
}

.upload-fab:disabled,
.refresh-fab:disabled {
  opacity: 0.5;
  cursor: not-allowed;
  transform: none;
}

.refresh-fab.spinning {
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}

@media (max-width: 600px) {
  .upload-fab,
  .refresh-fab,
  .view-fab {
    right: 16px;
  }

  .upload-fab {
    bottom: var(--fab-bottom-mobile, 68px);
    width: 40px;
    height: 40px;
    font-size: 16px;
  }

  .view-fab {
    /* The upload FAB keeps its 56px step on mobile (16 + 2×56 = 128), so this
       one sits at 72 to keep the gaps even: 16 / 16. */
    bottom: 72px;
    width: 40px;
    height: 40px;
    font-size: 16px;
  }

  .refresh-fab {
    bottom: 16px;
    width: 40px;
    height: 40px;
    font-size: 16px;
  }
}
</style>

<style>
/* ── Modal Card Override ──
   NOTE: with preset="card" the ROOT element is itself the .n-card, so a
   descendant selector like ".ske-modal .n-card" never matches it. Target
   .ske-modal directly (keeping the descendant form for safety) — otherwise the
   surface falls back to the translucent Card theme colour and the page
   underneath bleeds through the dialog text. */
.ske-modal,
.ske-modal .n-card {
  background-color: #161632 !important;
  border: 1px solid rgba(255, 255, 255, 0.15) !important;
  border-radius: 16px !important;
  box-shadow: 0 20px 60px rgba(0, 0, 0, 0.7) !important;
}

.ske-modal .n-card-header {
  padding-bottom: 16px !important;
}

.ske-modal .n-card-header__main {
  font-size: 17px !important;
  font-weight: 700 !important;
}

.ske-modal .n-card__content {
  padding-top: 0 !important;
}

.ske-modal .n-card__action {
  padding-top: 16px !important;
}

.modal-desc {
  font-size: 14px;
  color: var(--text-secondary);
  line-height: 1.6;
}

.modal-option {
  margin-top: 14px;
}

/* ── Move dialog ── */
.move-path-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 12px;
}

.move-path {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12.5px;
  color: var(--text-secondary);
}

.move-folders {
  margin-top: 10px;
  max-height: 240px;
  overflow-y: auto;
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.03);
}

.move-empty {
  margin: 0;
  padding: 14px;
}

.move-folder {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 10px 12px;
  border: 0;
  border-bottom: 1px solid rgba(255, 255, 255, 0.06);
  background: none;
  font: inherit;
  font-size: 13px;
  color: inherit;
  text-align: left;
  cursor: pointer;
}

.move-folder:last-child {
  border-bottom: none;
}

.move-folder:hover {
  background: rgba(255, 255, 255, 0.06);
}

.move-folder:disabled {
  cursor: default;
  opacity: 0.6;
}

.move-folder-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.move-blocked {
  margin: 10px 0 0;
  font-size: 12px;
  color: var(--warning, #d97706);
}

.move-error {
  margin: 10px 0 0;
  font-size: 12px;
  color: var(--danger);
}

.upload-file-list {
  max-height: 180px;
  overflow-y: auto;
  margin-top: 12px;
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.03);
}

.upload-file-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.06);
}

.upload-file-item:last-child {
  border-bottom: none;
}

.upload-file-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-primary);
}

.upload-file-size {
  flex-shrink: 0;
  color: var(--text-secondary);
  font-size: 12px;
}

.upload-progress {
  margin-top: 12px;
  margin-bottom: 0;
  color: var(--text-secondary);
  font-size: 13px;
}

/* Two halves on one track: pale is what the server received, solid is what it
   has written through to the storage backend. The solid one grows from the left
   on top, so the pale tail is exactly "in AList, not in the cloud yet". */
.upload-track {
  position: relative;
  height: 6px;
  margin-top: 10px;
  border-radius: 999px;
  background: var(--border-glass);
  overflow: hidden;
}

.upload-fill {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  border-radius: 999px;
  background: var(--accent-gradient);
  transition: width 0.2s ease;
}

.upload-fill.sent {
  background: color-mix(in srgb, var(--accent-end) 35%, transparent);
}

/* Delivered, but the cloud write cannot be measured: a moving band says "still
   working" without inventing a percentage nobody reports. */
.upload-sweep {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 45%;
  background: linear-gradient(
    90deg,
    transparent,
    color-mix(in srgb, var(--accent-end) 85%, transparent),
    transparent
  );
  animation: upload-sweep 1.5s linear infinite;
}

@keyframes upload-sweep {
  from {
    left: -45%;
  }
  to {
    left: 100%;
  }
}

.upload-stage {
  margin: 6px 0 0;
  color: var(--text-secondary);
  font-size: 12px;
}

.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
}

.modal-btn {
  min-width: 80px;
  height: 36px;
  border-radius: 10px !important;
  font-weight: 600;
  font-size: 13px;
}

.modal-btn.n-button--quaternary-type {
  background: rgba(255, 255, 255, 0.06) !important;
  border: 1px solid rgba(255, 255, 255, 0.12) !important;
  color: var(--text-secondary) !important;
}

.modal-btn.n-button--quaternary-type:hover {
  background: rgba(255, 255, 255, 0.1) !important;
  border-color: rgba(255, 255, 255, 0.2) !important;
  color: var(--text-primary) !important;
}

/* ── Context Menu ── */
.ctx-menu {
  position: fixed;
  z-index: 9999;
  min-width: 140px;
  padding: 6px 0;
  border-radius: 10px;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.4);
  transform-origin: top left;
}

/* Entrance: the panel scales out of the cursor, items follow in sequence. */
.ctx-pop-enter-active {
  transition: opacity 0.12s ease-out, transform 0.14s cubic-bezier(0.16, 1, 0.3, 1);
}

.ctx-pop-leave-active {
  transition: opacity 0.09s ease-in, transform 0.09s ease-in;
}

.ctx-pop-enter-from,
.ctx-pop-leave-to {
  opacity: 0;
  transform: scale(0.9) translateY(-4px);
}

.ctx-pop-enter-active .ctx-item {
  animation: ctx-item-in 0.16s ease-out both;
}

.ctx-pop-enter-active .ctx-item:nth-child(2) { animation-delay: 0.03s; }
.ctx-pop-enter-active .ctx-item:nth-child(3) { animation-delay: 0.06s; }
.ctx-pop-enter-active .ctx-item:nth-child(4) { animation-delay: 0.09s; }

@keyframes ctx-item-in {
  from {
    opacity: 0;
    transform: translateX(-5px);
  }
  to {
    opacity: 1;
    transform: translateX(0);
  }
}

@media (prefers-reduced-motion: reduce) {
  .ctx-pop-enter-active,
  .ctx-pop-leave-active {
    transition-duration: 0.01ms;
  }

  .ctx-pop-enter-active .ctx-item {
    animation: none;
  }
}

.ctx-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 16px;
  font-size: 13px;
  color: var(--text-primary);
  cursor: pointer;
  transition: background 0.12s;
}

.ctx-item:hover {
  background: rgba(255, 255, 255, 0.08);
}

.ctx-item.ctx-danger:hover {
  background: rgba(239, 68, 68, 0.15);
  color: #ef4444;
}
</style>
