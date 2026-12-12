/**
 * Download queue mirrors the main process, never owns it.
 *
 * Progress arrives as pushed snapshots rather than polling: a 4 GiB container
 * would otherwise need an IPC round-trip per percent. The first snapshot can
 * arrive before a view mounts, so the state module subscribes once for the
 * whole app and views simply read it.
 */
import { reactive } from 'vue'
import { t } from '../i18n.js'
import { patchSettings, session } from './session.js'

export const downloads = reactive({
  items: [],
  loading: false,
})

/**
 * Rows the workbench's decrypt panel queued.
 *
 * Module scope because the panel unmounts on navigation while the decryption
 * keeps running in main: the ids are what let it list the same rows again.
 */
export const workbenchDecryptIds = new Set()

/**
 * Containers that are waiting for a folder or a password.
 *
 * Same module-scope reason: choosing files is not blocked by an incomplete form,
 * and those choices must survive a trip to another page.
 */
export const workbenchDecryptPending = reactive([])

let unsubscribe = null

export function subscribeDownloads() {
  const bridge = window.ske?.downloads
  if (!bridge || unsubscribe) return
  unsubscribe = bridge.onUpdate((snapshot) => {
    downloads.items = snapshot
  })
}

export async function refreshDownloads() {
  const bridge = window.ske?.downloads
  if (!bridge) return
  downloads.loading = true
  try {
    const res = await bridge.list()
    if (res?.ok) downloads.items = res.downloads
  } finally {
    downloads.loading = false
  }
}

/**
 * Ask where to put plaintext once, then remember it.
 *
 * Downloading is the only flow that writes decrypted bytes to disk, so the
 * first one asks instead of silently picking a folder the user never saw.
 */
async function ensureDestDir() {
  const saved = session.settings?.download?.dir
  if (saved) return saved

  const picked = await window.ske.dialog.pickDirectory()
  if (!picked?.ok || !picked.path) throw new Error(t('errors.downloadCancelledNoDir'))

  await patchSettings({ download: { dir: picked.path } })
  return picked.path
}

/**
 * Queue one container for decryption.
 *
 * `destDir` and `password` are optional: the library flows take the download
 * folder and the unlocked session, while the workbench's decrypt panel names its
 * own folder and password because those containers sit outside any library.
 */
export async function enqueueDownload({
  mode = 'cloud',
  sessionId = '',
  path,
  name,
  destDir = '',
  password = '',
}) {
  const target = destDir || (await ensureDestDir())
  const res = await window.ske.downloads.add({
    mode,
    sessionId,
    path,
    name,
    destDir: target,
    password,
  })
  if (!res?.ok) throw new Error(res?.error || t('errors.enqueueDownloadFailed'))
  if (res.downloads) downloads.items = res.downloads
  return res.download
}

/**
 * Queue every file under a folder.
 *
 * The walk is a main-process job: only that side can decrypt the names needed
 * to recurse, so the renderer hands over the folder and gets a count back.
 */
export async function enqueueFolderDownload({ mode = 'cloud', sessionId = '', path, name }) {
  const destDir = await ensureDestDir()
  const res = await window.ske.downloads.addFolder({ mode, sessionId, path, name, destDir })
  if (!res?.ok) throw new Error(res?.error || t('errors.enqueueDownloadFailed'))
  if (res.downloads) downloads.items = res.downloads
  return res
}

/**
 * Queue a container or a folder picked from anywhere on disk.
 *
 * The workbench's decrypt panel uses this: it has its own password and folder,
 * and folder names are decrypted by main because only it can read the tree.
 */
export async function enqueueTreeDownload({ path, destDir, password, coverPaths = [] }) {
  const res = await window.ske.downloads.addTree({ path, destDir, password, coverPaths })
  if (!res?.ok) throw new Error(res?.error || t('errors.enqueueDownloadFailed'))
  if (res.downloads) downloads.items = res.downloads
  return { ids: res.ids || [], queued: res.queued || 0, skipped: res.skipped || 0 }
}

/**
 * Ask main which containers carry a preview.
 *
 * Header-only on the main side, so this needs no password: the decrypt panel
 * uses it to decide whether to ask about exporting covers at all.
 */
export async function scanContainerCovers(paths = [], password = '') {
  const res = await window.ske.downloads.scanCovers({ paths, password })
  if (!res?.ok) throw new Error(res?.error || t('errors.enqueueDownloadFailed'))
  return res.entries || []
}

export async function cancelDownload(id) {
  const res = await window.ske.downloads.cancel(id)
  if (!res?.ok) throw new Error(res?.error || t('errors.cancelFailed'))
  if (res.downloads) downloads.items = res.downloads
}

export async function clearDownloads() {
  const res = await window.ske.downloads.clear()
  if (!res?.ok) throw new Error(res?.error || t('errors.cleanFailed'))
  if (res.downloads) downloads.items = res.downloads
}

export async function revealDownload(id) {
  const res = await window.ske.downloads.reveal(id)
  if (!res?.ok) throw new Error(res?.error || t('errors.openFolderFailed'))
}

/** Finished rows: drop the record only, or the downloaded file with it too. */
export async function forgetDownload(id) {
  const res = await window.ske.downloads.forget(id)
  if (!res?.ok) throw new Error(res?.error || t('errors.cleanFailed'))
  if (res.downloads) downloads.items = res.downloads
}

export async function deleteDownloadFile(id) {
  const res = await window.ske.downloads.deleteFile(id)
  if (!res?.ok) throw new Error(res?.error || t('errors.deleteFileFailed'))
  if (res.downloads) downloads.items = res.downloads
}
