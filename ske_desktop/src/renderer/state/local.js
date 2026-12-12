/**
 * Local library state. The local password is independent of any cloud profile.
 */
import { reactive } from 'vue'
import { t } from '../i18n.js'
import { playEntry } from './player.js'

export const local = reactive({
  unlocked: false,
  root: '',
  /** Configs: one folder and one password each; `activeId` is the open one. */
  libraries: [],
  activeId: '',
  path: '/',
  entries: [],
  loading: false,
  error: '',
})

function applyStatus(res) {
  local.unlocked = !!res.unlocked
  local.root = res.root || ''
  local.libraries = Array.isArray(res.libraries) ? res.libraries : []
  local.activeId = res.activeId || ''
}

export function activeLibrary() {
  return local.libraries.find((item) => item.id === local.activeId) || null
}

export async function refreshLocalStatus() {
  const res = await window.ske.local.status()
  if (!res?.ok) return
  applyStatus(res)
}

export async function unlockLocal(password) {
  const res = await window.ske.local.unlock(password)
  if (!res?.ok) throw new Error(res?.error || t('errors.unlockFailed'))
  applyStatus(res)
  if (local.root) await loadLocal('/')
}

export async function lockLocal() {
  await window.ske.local.lock()
  local.unlocked = false
  local.path = '/'
  local.entries = []
}

/**
 * Create or edit a config, from the profiles page.
 *
 * `remember` is the user's call: with it the password is sealed by the OS
 * keychain and the config opens without asking, without it the password lives
 * for this session only.
 */
export async function saveLocalLibrary(payload = {}) {
  const wasActive = local.activeId
  const wasRoot = local.root
  const res = await window.ske.local.saveLibrary(payload)
  if (!res?.ok) throw new Error(res?.error || t('errors.openDirFailed'))
  applyStatus(res)
  // Editing another config must not reset where the user is standing.
  if (local.activeId !== wasActive || local.root !== wasRoot) await loadLocal('/')
  return res
}

/** Switch configs; a remembered password opens the folder without a prompt. */
export async function selectLocalLibrary(id) {
  const res = await window.ske.local.selectLibrary(id)
  if (!res?.ok) throw new Error(res?.error || t('errors.openDirFailed'))
  applyStatus(res)
  if (local.unlocked) await loadLocal('/')
  else {
    local.path = '/'
    local.entries = []
  }
}

/** Forget a config. Nothing on disk is deleted. */
export async function removeLocalLibrary(id) {
  const res = await window.ske.local.removeLibrary(id)
  if (!res?.ok) throw new Error(res?.error || t('errors.openDirFailed'))
  applyStatus(res)
  if (local.unlocked && local.root) await loadLocal('/')
  else {
    local.path = '/'
    local.entries = []
  }
}

export async function loadLocal(path = '/') {
  if (!local.unlocked || !local.root) return
  local.loading = true
  local.error = ''
  try {
    const res = await window.ske.local.list(path)
    if (!res?.ok) throw new Error(res?.error || t('errors.readDirFailed'))
    local.path = res.path
    local.entries = res.entries
  } catch (err) {
    local.error = err.message
    local.entries = []
  } finally {
    local.loading = false
  }
}

// ── Playing ──
const PLAYABLE_KINDS = new Set(['video', 'audio', 'image'])

/**
 * Play one entry of the folder the library is standing in.
 *
 * The listing guesses `kind` from the decrypted name, which is wrong for any
 * container whose name was damaged — it still stores its own type, so ask the
 * container before refusing. The mini-playlist is that folder filtered to the
 * same kind, exactly like opening a row by hand.
 */
export async function playLocalEntry(entry) {
  if (entry.locked) throw new Error(t('local.decryptFailed'))

  let kind = entry.kind
  if (!PLAYABLE_KINDS.has(kind)) {
    kind = (await probeKind(entry)) || kind
    if (!PLAYABLE_KINDS.has(kind)) throw new Error(t('local.unsupported'))
  }

  const playlist = local.entries
    .filter((item) => !item.isDir && !item.locked && item.kind === kind)
    .map((item) => ({ mode: 'local', path: item.path, name: item.name, kind: item.kind }))
  const index = playlist.findIndex((item) => item.path === entry.path)

  await playEntry({ mode: 'local', path: entry.path, name: entry.name, kind }, { playlist, index })
}

/**
 * The kind the container itself reports, or `entry.kind` when it cannot be read.
 *
 * Costs one short read of the header plus the metadata block; the session is
 * closed again immediately. A failure leaves the caller's name-based verdict
 * standing, so an unreadable file still reports "unsupported" rather than
 * hanging on a probe.
 */
async function probeKind(entry) {
  try {
    const res = await window.ske.media.probeKind({ target: entry.path, name: entry.name })
    return res?.kind || entry.kind
  } catch {
    return entry.kind
  }
}

// ── File-manager writes ──
// Same operations as the cloud library, applied to the selected directory. The
// listing is re-read afterwards so encrypted names come back decrypted.

export async function makeFolder(path, name, encrypt = true) {
  const res = await window.ske.local.mkdir({ path, name, encrypt })
  if (!res?.ok) throw new Error(res?.error || t('errors.mkdirFailed'))
  await loadLocal(path)
  return res
}

export async function renameEntry(path, newName) {
  const res = await window.ske.local.rename({ path, newName })
  if (!res?.ok) throw new Error(res?.error || t('errors.renameFailed'))
  await loadLocal(local.path)
  return res
}

export async function removeEntry(path) {
  const res = await window.ske.local.remove({ path })
  if (!res?.ok) throw new Error(res?.error || t('errors.deleteFailed'))
  await loadLocal(local.path)
  return res
}

/**
 * Delete several entries in one go.
 *
 * The main process removes one path per call, so this loops and re-reads the
 * listing once afterwards. Failures are collected rather than thrown: a batch
 * that lost one file should still delete the others and tell the caller which
 * path fell over.
 */
export async function removeEntries(paths) {
  const failed = []
  for (const path of paths) {
    const res = await window.ske.local.remove({ path })
    if (!res?.ok) failed.push({ path, error: res?.error || t('errors.deleteFailed') })
  }
  await loadLocal(local.path)
  return failed
}

/** The last segment of a path: what a root is called in the toolbar. */
export function rootLabel(dir = '') {
  const parts = String(dir).split(/[\\/]/).filter(Boolean)
  return parts.length ? parts[parts.length - 1] : ''
}

export function localCrumbs(path = local.path) {
  const parts = path.split('/').filter(Boolean)
  // With several configs, a bare "root" crumb would not say which folder this is.
  const name = activeLibrary()?.name || rootLabel(local.root)
  const list = [{ label: name || t('common.root'), path: '/' }]
  let acc = ''
  for (const part of parts) {
    acc += `/${part}`
    list.push({ label: part, path: acc })
  }
  return list
}

export function formatSize(bytes) {
  if (!bytes) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`
}
