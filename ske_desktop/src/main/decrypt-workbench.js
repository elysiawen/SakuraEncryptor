/**
 * The workbench's "decrypt what I picked" flow.
 *
 * `DownloadQueue` is generic on purpose: it writes one container into one
 * plaintext file, for a library or for the cloud, and knows nothing about where
 * the request came from. This module is the workbench's own entry point — a file
 * or a whole folder chosen anywhere on disk, decrypted with a password the user
 * typed, with the tree rebuilt under the real (decrypted) folder names.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { t } from './i18n.js'
import { deriveNameKey, tryDecryptName } from './ske-names.js'
import { hasPreview, probeContainer } from './cover-export.js'
import { safeSegment } from './fs-names.js'

/**
 * The real name behind a container the user picked outside a library.
 *
 * There is no listing to read a decrypted name from, so the password doubles as
 * the key to the name: containers are stored under an encrypted token on purpose.
 */
export function plainName(name, password) {
  return tryDecryptName(name, deriveNameKey(password)) || name.replace(/\.ske$/i, '')
}

/**
 * Walk a local path and report every container under it.
 *
 * One traversal for both callers: `addTree` rebuilds the tree by real folder
 * name and wants a count of what it left behind, while `scanCovers` only wants
 * the paths. `nameKey` is what makes `segments` meaningful — without it the
 * folder names are kept as they are, and the caller ignores them.
 *
 * @param {string} targetPath  a container or a folder
 * @param {object} options
 * @param {Buffer|null} [options.nameKey]  decrypt folder names with this key
 * @param {string[]} [options.segments]    folder chain built so far
 * @param {Set<string>} [options.seen]     keeps a looping mount from hanging
 * @param {(filePath: string, segments: string[]) => void} options.onFile
 * @returns {Promise<number>} entries the walk could not use
 */
export async function walkContainers(targetPath, { nameKey = null, segments = [], seen = new Set(), onFile }) {
  const stats = await fsp.stat(targetPath).catch(() => null)
  if (!stats) return 1

  if (stats.isFile()) {
    if (!(await probeContainer(targetPath))) return 1
    onFile(targetPath, segments)
    return 0
  }
  if (!stats.isDirectory() || seen.has(targetPath)) return 0
  seen.add(targetPath)

  let entries = []
  try {
    entries = await fsp.readdir(targetPath, { withFileTypes: true })
  } catch {
    return 1
  }

  let skipped = 0
  for (const entry of entries) {
    const full = path.join(targetPath, entry.name)
    if (entry.isDirectory()) {
      const name = nameKey ? safeSegment(tryDecryptName(entry.name, nameKey) || entry.name) : entry.name
      skipped += await walkContainers(full, { nameKey, segments: [...segments, name], seen, onFile })
      continue
    }
    if (!entry.isFile() || !(await probeContainer(full))) {
      skipped += 1
      continue
    }
    onFile(full, segments)
  }
  return skipped
}

/**
 * Queue a container or a whole folder picked from anywhere on disk.
 *
 * `DownloadQueue.addFolder` walks a library or cloud folder, where names come
 * from a listing that is already decrypted. This one has nothing but the
 * password: folder names are encrypted too, so they are decrypted with the same
 * key and the tree is rebuilt under the real names. Non-containers are left
 * alone — they are already plaintext.
 *
 * @param {import('./downloads.js').DownloadQueue} queue
 */
export async function addTree(queue, { path: treePath, destDir, password, coverPaths = [] } = {}) {
  if (!treePath) throw new Error(t('errors.pathMissing'))
  if (!destDir) throw new Error(t('errors.needDownloadDir'))
  if (!password) throw new Error(t('errors.needSecret'))

  const stats = await fsp.stat(treePath).catch(() => null)
  if (!stats) throw new Error(t('errors.pathMissing'))

  const key = deriveNameKey(password)
  const covers = new Set(coverPaths)
  const ids = []

  if (stats.isFile()) {
    if (!(await probeContainer(treePath))) throw new Error(t('errors.notAContainer'))
    const name = path.basename(treePath)
    const row = queue.add({
      mode: 'local',
      path: treePath,
      name,
      outputName: plainName(name, password),
      destDir,
      password,
      exportCover: covers.has(treePath),
    })
    return { ids: [row.id], queued: 1, skipped: 0 }
  }

  const base = path.basename(treePath) || 'decrypted'
  const root = safeSegment(tryDecryptName(base, key) || base)
  const files = []
  const skipped = await walkContainers(treePath, {
    nameKey: key,
    onFile: (filePath, segments) => files.push({ path: filePath, segments }),
  })

  if (!files.length) throw new Error(t('errors.folderNothingDownloadable'))

  for (const file of files) {
    const name = path.basename(file.path)
    const row = queue.add({
      mode: 'local',
      path: file.path,
      name,
      outputName: plainName(name, password),
      destDir: path.join(destDir, root, ...file.segments),
      password,
      exportCover: covers.has(file.path),
    })
    ids.push(row.id)
  }

  return { ids, queued: ids.length, skipped }
}

/**
 * List the containers under the given paths, and which of them have a preview.
 *
 * Only headers are read, so a password is optional: the preview envelope's
 * length is public. When one is given, the encrypted names are turned back into
 * real ones — the envelope scan alone cannot decrypt a name.
 */
export async function scanCovers({ paths = [], password = '' } = {}) {
  const entries = []
  for (const item of paths) {
    await walkContainers(item, {
      onFile: (filePath) => entries.push({ path: filePath, name: path.basename(filePath), hasCover: false }),
    })
  }

  const key = password ? deriveNameKey(password) : null
  for (const entry of entries) {
    if (key) {
      const plain = tryDecryptName(path.basename(entry.path), key)
      if (plain) entry.name = plain
    }
    entry.hasCover = await hasPreview(entry.path)
  }
  return entries
}
