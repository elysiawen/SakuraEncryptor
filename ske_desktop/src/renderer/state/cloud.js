/**
 * Cloud browsing state.
 *
 * The renderer never sees a password or the name key: it asks for a plaintext
 * listing and gets names, sizes and ready-made preview URLs back.
 */
import { reactive } from 'vue'
import { waitUntilRunning } from './embedded.js'
import { t } from '../i18n.js'
import { activeProfile } from './session.js'

export const cloud = reactive({
  sessionId: '',
  profileId: null,
  connected: false,
  connecting: false,
  /** The built-in server is still coming up, so connecting has not started. */
  starting: false,
  loading: false,
  path: '/',
  entries: [],
  error: '',
  // OpenList-only: the account uses 2FA and the last attempt had no code.
  needsOtp: false,
})

function reset() {
  cloud.sessionId = ''
  cloud.profileId = null
  cloud.connected = false
  cloud.path = '/'
  cloud.entries = []
  cloud.error = ''
  cloud.needsOtp = false
}

/**
 * Connect to the active profile, reusing the session when it already matches.
 *
 * `otpCode` is the retry path for an OpenList account with 2FA: the first
 * attempt fails with `needsOtp`, the view asks for the code, and the retry
 * carries it.
 */
export async function ensureConnected({ force = false, otpCode = '' } = {}) {
  const profile = activeProfile.value
  if (!profile) {
    reset()
    return false
  }
  if (!force && cloud.connected && cloud.profileId === profile.id) return true

  if (cloud.sessionId) {
    window.ske.cloud.disconnect(cloud.sessionId).catch(() => {})
  }
  reset()

  cloud.connecting = true
  try {
    // An embedded profile points at 127.0.0.1:port, and that port is not open
    // yet on a cold start — main starts the server in parallel with the window.
    // Waiting is the difference between "无法连接云端" on launch and a directory.
    if (profile.embedded) {
      cloud.starting = true
      await waitUntilRunning()
      cloud.starting = false
    }

    const res = await window.ske.cloud.connect(profile.id, otpCode)
    if (!res?.ok) {
      cloud.needsOtp = !!res?.needsOtp
      throw new Error(res?.error || t('errors.connectFailed'))
    }

    cloud.sessionId = res.session.sessionId
    cloud.profileId = profile.id
    cloud.connected = true
    await load('/')
    return true
  } catch (err) {
    cloud.error = err.message
    cloud.connected = false
    return false
  } finally {
    cloud.connecting = false
    cloud.starting = false
  }
}

/**
 * List a folder.
 *
 * `refresh` mirrors the web client's manual-refresh button: it asks the server
 * to bypass its directory cache. Navigation leaves it off, so browsing stays
 * served from the cache; only the refresh action pays for a re-scan.
 */
export async function load(path = cloud.path, { refresh = false } = {}) {
  if (!cloud.connected) return
  cloud.loading = true
  cloud.error = ''
  try {
    const res = await window.ske.cloud.list(cloud.sessionId, path, refresh)
    if (!res?.ok) throw new Error(res?.error || t('errors.readDirFailed'))
    cloud.path = res.path || '/'
    cloud.entries = res.entries || []
  } catch (err) {
    cloud.error = err.message
    cloud.entries = []
  } finally {
    cloud.loading = false
  }
}

export async function disconnect() {
  if (cloud.sessionId) {
    await window.ske.cloud.disconnect(cloud.sessionId).catch(() => {})
  }
  reset()
}

// ── File-manager writes ──
// Each one re-lists afterwards: an encrypted name is a token the renderer never
// sees, so the authoritative display name has to come back from the server.

export async function makeFolder(path, name, encrypt = true) {
  const res = await window.ske.cloud.mkdir({ sessionId: cloud.sessionId, path, name, encrypt })
  if (!res?.ok) throw new Error(res?.error || t('errors.mkdirFailed'))
  await load(path)
  return res
}

export async function renameEntry(path, newName) {
  const res = await window.ske.cloud.rename({ sessionId: cloud.sessionId, path, newName })
  if (!res?.ok) throw new Error(res?.error || t('errors.renameFailed'))
  await load(cloud.path)
  return res
}

export async function removeEntry(path) {
  const res = await window.ske.cloud.remove({ sessionId: cloud.sessionId, path })
  if (!res?.ok) throw new Error(res?.error || t('errors.deleteFailed'))
  await load(cloud.path)
  return res
}

/**
 * Move entries into another folder.
 *
 * The main process keeps the stored names, so moving an encrypted file does not
 * re-encrypt it. Re-listing afterwards is enough: both folders are marked stale
 * on the main side, so the server's directory cache is bypassed for this one
 * read.
 */
export async function moveEntries(paths, destination) {
  const res = await window.ske.cloud.move({
    sessionId: cloud.sessionId,
    paths,
    destination,
  })
  if (!res?.ok) throw new Error(res?.error || t('errors.moveFailed'))
  await load(cloud.path)
  return res
}

/**
 * Delete several entries in one go.
 *
 * The server deletes one path per call, so this loops and re-lists once
 * afterwards. Failures are collected rather than thrown: a batch that lost one
 * file should still delete the others and tell the caller which path fell over.
 */
export async function removeEntries(paths) {
  const sessionId = cloud.sessionId
  const failed = []
  for (const path of paths) {
    const res = await window.ske.cloud.remove({ sessionId, path })
    if (!res?.ok) failed.push({ path, error: res?.error || t('errors.deleteFailed') })
  }
  await load(cloud.path)
  return failed
}

/** Breadcrumb segments, from the root down to the current folder. */
export function crumbs(path = cloud.path) {
  const parts = path.split('/').filter(Boolean)
  const list = [{ label: t('common.root'), path: '/' }]
  let acc = ''
  for (const part of parts) {
    acc += `/${part}`
    list.push({ label: part, path: acc })
  }
  return list
}

export function parentOf(path = cloud.path) {
  const parts = path.split('/').filter(Boolean)
  parts.pop()
  return parts.length ? `/${parts.join('/')}` : '/'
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

export function playable(entry) {
  return !entry.isDir && !entry.locked && ['video', 'audio', 'image'].includes(entry.kind)
}
