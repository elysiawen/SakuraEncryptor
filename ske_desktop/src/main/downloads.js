/**
 * Download queue: decrypt one container into a plaintext file on disk.
 *
 * Downloads reuse the media path on purpose. `MediaRegistry` already knows how
 * to turn a `.ske` container — a local path or a signed remote URL — into a
 * plaintext byte stream, so "download" is that same stream written to a file
 * instead of to an HTTP response. One decryption implementation, two consumers,
 * which is what keeps range seeking and downloads from drifting apart.
 *
 * Plaintext on disk is the one place the zero-knowledge design makes an
 * exception, and only when the user explicitly asks for it.
 */
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import { t } from './i18n.js'
import path from 'node:path'
import { deriveNameKey, tryDecryptName } from './ske-names.js'
import { looksLikeContainer, parsePrefix, PROBE_SIZE, readThumbnail } from './ske-format.js'

/**
 * Two at a time for the same reason as encryption jobs: AES-GCM saturates a
 * core, and the rest of the time is network or disk. More workers mostly make
 * the progress bars lie.
 */
const DEFAULT_CONCURRENT = 2
const EMIT_INTERVAL_MS = 150

/**
 * One path component that is safe to create inside the chosen download folder.
 *
 * Names come from the storage, not from this app, so a separator or a `..`
 * would rebuild the tree somewhere other than the folder the user picked.
 */
function safeSegment(value) {
  const name = String(value ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .trim()
  return !name || name === '.' || name === '..' ? '_' : name
}

/**
 * The real name behind a container the user picked outside a library.
 *
 * There is no listing to read a decrypted name from, so the password doubles as
 * the key to the name: containers are stored under an encrypted token on purpose.
 */
function plainName(name, password) {
  return tryDecryptName(name, deriveNameKey(password)) || name.replace(/\.ske$/i, '')
}

/**
 * A local file shaped like the reader's `{ size, read }` source.
 *
 * Only probes and previews use it: a container's preview sits right after the
 * header, so this never touches the encrypted body.
 */
async function openFileSource(filePath) {
  const handle = await fsp.open(filePath, 'r')
  const { size } = await handle.stat()
  return {
    size,
    read: async (offset, length) => {
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await handle.read(buffer, 0, length, offset)
      return buffer.subarray(0, bytesRead)
    },
    close: () => handle.close(),
  }
}

/**
 * Read a local file's container header, or null when it is not a container.
 *
 * The extension is no guide: a library stores containers under the encrypted
 * token itself, without `.ske`, so only the magic bytes are trustworthy.
 */
async function probeContainer(filePath) {
  let source = null
  try {
    source = await openFileSource(filePath)
    const probe = await source.read(0, PROBE_SIZE)
    if (!looksLikeContainer(probe)) return null
    return parsePrefix(probe)
  } catch {
    return null
  } finally {
    await source?.close().catch(() => {})
  }
}

/** True when a container carries a preview, decided by its header alone. */
async function hasPreview(filePath) {
  const prefix = await probeContainer(filePath)
  return !!prefix && prefix.thumbLen > 0
}

/** Pick a free name: `movie.mp4`, `movie (2).mp4`, … */
async function uniquePath(dir, name) {
  const { name: base, ext } = path.parse(name)
  let candidate = path.join(dir, name)
  let counter = 1

  for (;;) {
    try {
      await fsp.access(candidate)
    } catch {
      return candidate
    }
    counter += 1
    candidate = path.join(dir, `${base} (${counter})${ext}`)
  }
}

export class DownloadQueue {
  /**
   * @param {object} options
   * @param {import('./media-router.js').MediaRegistry} options.registry
   * @param {import('./cloud.js').CloudService} options.cloud
   * @param {import('./local-fs.js').LocalLibrary} options.localLibrary
   * @param {import('./transfer-history.js').TransferHistory} [options.history]
   * @param {(jobs: object[]) => void} [options.onUpdate]
   */
  constructor({
    registry,
    cloud,
    localLibrary,
    history,
    onUpdate,
    maxConcurrent = DEFAULT_CONCURRENT,
  } = {}) {
    this.registry = registry
    this.cloud = cloud
    this.localLibrary = localLibrary
    this.history = history
    this.onUpdate = onUpdate
    this.maxConcurrent = Math.max(1, maxConcurrent)
    this.items = new Map()
    this.pending = []
    this.controllers = new Map()
    this.running = 0
    this.emitTimer = null
  }

  #scheduleEmit() {
    if (this.emitTimer) return
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null
      this.onUpdate?.(this.snapshot())
    }, EMIT_INTERVAL_MS)
  }

  /** Public shape: paths the UI can show, no credentials. */
  snapshot() {
    return [...this.items.values()].map((job) => ({
      id: job.id,
      mode: job.mode,
      name: job.name,
      sourcePath: job.path,
      status: job.status,
      totalBytes: job.totalBytes,
      doneBytes: job.doneBytes,
      destDir: job.destDir,
      outPath: job.outPath,
      error: job.error,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    }))
  }

  /**
   * Put settled rows back after a restart.
   *
   * They go into the same map as live jobs, which is what makes them behave
   * exactly like rows finished in this session — "show in folder" only needs
   * `outPath`, and nothing in the UI can tell the difference.
   */
  restore(records = []) {
    for (const record of records) {
      if (!record?.id || this.items.has(record.id)) continue
      this.items.set(record.id, {
        id: record.id,
        mode: record.mode === 'local' ? 'local' : 'cloud',
        sessionId: '',
        path: record.sourcePath || '',
        name: record.name || '',
        destDir: record.destDir || '',
        status: ['done', 'failed', 'cancelled'].includes(record.status) ? record.status : 'failed',
        totalBytes: record.totalBytes || 0,
        doneBytes: record.doneBytes || 0,
        outPath: record.outPath || '',
        error: record.error || '',
        startedAt: record.startedAt || 0,
        finishedAt: record.finishedAt || 0,
      })
    }
    if (records.length) this.#scheduleEmit()
  }

  /** What survives a restart: the row the user saw, and nothing else. */
  #record(job) {
    return {
      kind: 'download',
      id: job.id,
      name: job.name,
      mode: job.mode,
      sourcePath: job.path,
      destDir: job.destDir,
      outPath: job.outPath,
      status: job.status,
      totalBytes: job.totalBytes,
      doneBytes: job.doneBytes,
      error: job.error,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    }
  }

  #remember(job) {
    this.history?.remember(this.#record(job))
  }

  add({ mode = 'cloud', sessionId = '', path: plainPath, name, destDir, password = '', exportCover = false } = {}) {
    if (!plainPath) throw new Error(t('errors.pathMissing'))
    if (!destDir) throw new Error(t('errors.needDownloadDir'))

    const job = {
      id: crypto.randomBytes(6).toString('hex'),
      mode: mode === 'local' ? 'local' : 'cloud',
      sessionId,
      path: plainPath,
      name: name || path.posix.basename(plainPath),
      destDir,
      // Only the workbench's decrypt panel passes one: it decrypts files that
      // are not inside a configured library, so there is no session key to
      // borrow. Session-only, never part of a snapshot or a history record.
      password: String(password || ''),
      // Also workbench-only: write the container's preview next to the plaintext.
      exportCover: !!exportCover,
      status: 'queued',
      totalBytes: 0,
      doneBytes: 0,
      outPath: '',
      error: '',
      startedAt: 0,
      finishedAt: 0,
    }

    this.items.set(job.id, job)
    this.pending.push(job)
    this.#scheduleEmit()
    this.#pump()

    return { id: job.id, name: job.name, status: job.status }
  }

  /**
   * Queue every file under a folder, keeping the tree's shape.
   *
   * The walk happens here because names are decrypted here: the renderer only
   * holds display names, so it cannot tell a locked entry from a plain one. Each
   * file becomes its own job, so the queue's concurrency limit still applies and
   * every row can be cancelled on its own.
   */
  async addFolder({ mode = 'cloud', sessionId = '', path: folderPath, name, destDir } = {}) {
    if (!folderPath) throw new Error(t('errors.pathMissing'))
    if (!destDir) throw new Error(t('errors.needDownloadDir'))

    const source = mode === 'local' ? 'local' : 'cloud'
    const root = safeSegment(name || path.posix.basename(folderPath) || 'download')
    const found = { files: [], skipped: 0 }
    await this.#collect(source, sessionId, folderPath, [], found, new Set())

    if (!found.files.length) throw new Error(t('errors.folderNothingDownloadable'))

    for (const file of found.files) {
      this.add({
        mode: source,
        sessionId,
        path: file.path,
        name: file.name,
        destDir: path.join(destDir, root, ...file.segments),
      })
    }

    return { folder: root, queued: found.files.length, skipped: found.skipped }
  }

  /**
   * Queue a container or a whole folder picked from anywhere on disk.
   *
   * `addFolder` walks a library or cloud folder, where names come from a listing
   * that is already decrypted. This one has nothing but the password: folder
   * names are encrypted too, so they are decrypted with the same key and the tree
   * is rebuilt under the real names. Non-containers are left alone — they are
   * already plaintext.
   */
  async addTree({ path: treePath, destDir, password, coverPaths = [] } = {}) {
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
      const row = this.add({
        mode: 'local',
        path: treePath,
        name: path.basename(treePath),
        destDir,
        password,
        exportCover: covers.has(treePath),
      })
      return { ids: [row.id], queued: 1, skipped: 0 }
    }

    const base = path.basename(treePath) || 'decrypted'
    const root = safeSegment(tryDecryptName(base, key) || base)
    const found = { files: [], skipped: 0 }
    await this.#walkTree(treePath, [], found, key, new Set())

    if (!found.files.length) throw new Error(t('errors.folderNothingDownloadable'))

    for (const file of found.files) {
      const row = this.add({
        mode: 'local',
        path: file.path,
        name: path.basename(file.path),
        destDir: path.join(destDir, root, ...file.segments),
        password,
        exportCover: covers.has(file.path),
      })
      ids.push(row.id)
    }

    return { ids, queued: ids.length, skipped: found.skipped }
  }

  /**
   * List the containers under the given paths, and which of them have a preview.
   *
   * Only headers are read, so a password is optional: the preview envelope's
   * length is public. When one is given, the encrypted names are turned back into
   * real ones — the envelope scan alone cannot decrypt a name.
   */
  async scanCovers({ paths = [], password = '' } = {}) {
    const entries = []
    for (const item of paths) {
      await this.#collectContainers(item, entries, new Set())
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

  async #collectContainers(targetPath, entries, seen) {
    const stats = await fsp.stat(targetPath).catch(() => null)
    if (!stats) return

    if (stats.isFile()) {
      if (await probeContainer(targetPath)) {
        entries.push({ path: targetPath, name: path.basename(targetPath), hasCover: false })
      }
      return
    }

    if (!stats.isDirectory() || seen.has(targetPath)) return
    seen.add(targetPath)

    let children = []
    try {
      children = await fsp.readdir(targetPath, { withFileTypes: true })
    } catch {
      return
    }

    for (const child of children) {
      const full = path.join(targetPath, child.name)
      if (child.isDirectory()) await this.#collectContainers(full, entries, seen)
      else if (child.isFile() && (await probeContainer(full))) {
        entries.push({ path: full, name: child.name, hasCover: false })
      }
    }
  }

  /** Walk a folder picked outside any library, rebuilding the tree by real name. */
  async #walkTree(dirPath, segments, found, key, seen) {
    if (seen.has(dirPath)) return
    seen.add(dirPath)

    let entries = []
    try {
      entries = await fsp.readdir(dirPath, { withFileTypes: true })
    } catch {
      found.skipped += 1
      return
    }

    for (const entry of entries) {
      const full = path.join(dirPath, entry.name)
      if (entry.isDirectory()) {
        const name = safeSegment(tryDecryptName(entry.name, key) || entry.name)
        await this.#walkTree(full, [...segments, name], found, key, seen)
        continue
      }
      if (!entry.isFile() || !(await probeContainer(full))) {
        found.skipped += 1
        continue
      }
      found.files.push({ path: full, segments })
    }
  }

  /** Depth-first walk of one folder; `seen` keeps a looping mount from hanging. */
  async #collect(mode, sessionId, dirPath, segments, found, seen) {    if (seen.has(dirPath)) return
    seen.add(dirPath)

    const listing =
      mode === 'local'
        ? await this.localLibrary.list(dirPath)
        : await this.cloud.list(sessionId, dirPath)

    for (const entry of listing.entries) {
      if (entry.isDir) {
        const next = [...segments, safeSegment(entry.name)]
        await this.#collect(mode, sessionId, entry.path, next, found, seen)
        continue
      }

      // A locked container failed the key check, so there are no bytes to write.
      if (entry.locked) {
        found.skipped += 1
        continue
      }
      // A plain file in the local library is already plaintext on this disk.
      if (mode === 'local' && !entry.encrypted) continue

      found.files.push({ path: entry.path, name: entry.name, segments })
    }
  }

  /** Resolve the container to a password plus a target `sources.js` understands. */
  async #source(job) {
    if (job.mode === 'local') {
      // A job that brought its own password is being decrypted outside any
      // library: the path is absolute, and the library session plays no part.
      if (job.password) {
        return { target: path.resolve(job.path), password: job.password }
      }
      if (!this.localLibrary?.unlocked) throw new Error(t('errors.localLocked'))
      return {
        target: this.localLibrary.filePath(job.path),
        password: this.localLibrary.password,
      }
    }

    const session = this.cloud.get(job.sessionId)
    const { rawUrl } = await this.cloud.resolve(job.sessionId, job.path)
    return { target: rawUrl, password: session.skePassword }
  }

  #pump() {
    while (this.running < this.maxConcurrent && this.pending.length) {
      const job = this.pending.shift()
      if (job.status !== 'queued') continue
      this.running += 1
      this.#run(job)
        .catch(() => {})
        .finally(() => {
          this.running -= 1
          this.#pump()
        })
    }
  }

  async #run(job) {
    job.status = 'running'
    job.startedAt = Date.now()
    this.#scheduleEmit()

    const controller = new AbortController()
    this.controllers.set(job.id, controller)

    let mediaId = ''
    let outPath = ''
    let handle = null

    try {
      await fsp.mkdir(job.destDir, { recursive: true })

      const { target, password } = await this.#source(job)
      const info = await this.registry.open({ target, password, name: job.name })
      mediaId = info.id
      job.totalBytes = info.size

      outPath = await uniquePath(job.destDir, job.password ? plainName(job.name, job.password) : job.name)
      job.outPath = outPath
      this.#scheduleEmit()

      const media = this.registry.get(mediaId)
      handle = await fsp.open(outPath, 'w')

      if (info.size > 0) {
        for await (const chunk of media.readRange(0, info.size - 1)) {
          if (controller.signal.aborted) throw new Error(t('errors.cancelled'))
          await handle.write(chunk)
          job.doneBytes += chunk.length
          this.#scheduleEmit()
        }
      }

      job.status = 'done'
      // The preview is a nice-to-have: failing to write it must not fail a
      // successful decryption.
      if (job.exportCover) await this.#writeCover(job).catch(() => {})
    } catch (err) {
      job.status = controller.signal.aborted ? 'cancelled' : 'failed'
      job.error = err.message
      // A half-written file is worse than none: the user cannot tell it apart
      // from a complete download.
      if (outPath) await fsp.rm(outPath, { force: true }).catch(() => {})
      job.outPath = ''
    } finally {
      await handle?.close().catch(() => {})
      if (mediaId) await this.registry.close(mediaId).catch(() => {})
      this.controllers.delete(job.id)
      job.finishedAt = Date.now()
      this.#remember(job)
      this.#scheduleEmit()
    }
  }

  /**
   * Write the container's preview next to the plaintext file.
   *
   * The preview is a JPEG envelope inside the container, unlocked by the same
   * password, so exporting it costs one more header read and no extra key.
   */
  async #writeCover(job) {
    if (!job.outPath || !job.password) return

    let source = null
    try {
      source = await openFileSource(path.resolve(job.path))
      const thumbnail = await readThumbnail(source, job.password)
      if (!thumbnail) return
      const name = `${path.parse(job.outPath).name}.jpg`
      const coverPath = await uniquePath(path.dirname(job.outPath), name)
      await fsp.writeFile(coverPath, thumbnail)
    } finally {
      await source?.close().catch(() => {})
    }
  }

  cancel(id) {
    const job = this.items.get(id)
    if (!job) return false

    if (job.status === 'queued') {
      job.status = 'cancelled'
      job.finishedAt = Date.now()
      this.pending = this.pending.filter((item) => item.id !== id)
      this.#remember(job)
      this.#scheduleEmit()
      return true
    }

    const controller = this.controllers.get(id)
    if (controller) {
      controller.abort()
      return true
    }
    return false
  }

  /** Drop finished rows so the list does not grow without bound. */
  clearFinished() {
    const cleared = []
    for (const [id, job] of this.items) {
      if (['done', 'failed', 'cancelled'].includes(job.status)) {
        this.items.delete(id)
        cleared.push(id)
      }
    }
    // The history is what makes them come back on the next launch.
    this.history?.forget('download', cleared)
    this.#scheduleEmit()
    return this.snapshot()
  }

  /**
   * Drop one settled row and its history line, leaving the file on disk.
   *
   * @returns {boolean} whether a row was there to drop
   */
  forget(id) {
    const job = this.items.get(id)
    if (!job) return false
    if (job.status === 'queued' || job.status === 'running') return false
    this.items.delete(id)
    this.history?.forget('download', [id])
    this.#scheduleEmit()
    return true
  }

  /**
   * Delete the downloaded file, then the row.
   *
   * Only a finished download has a path worth deleting: a failed one already
   * removed its half-written file, and `outPath` was cleared with it.
   *
   * @returns {Promise<boolean>} whether a row was dropped
   */
  async deleteFile(id) {
    const job = this.items.get(id)
    if (!job) return false
    if (job.status !== 'done' || !job.outPath) return false

    await fsp.rm(job.outPath, { force: true }).catch((err) => {
      // A file the user already moved away is not an error worth a dialog.
      if (err.code !== 'ENOENT') throw err
    })
    return this.forget(id)
  }

  cancelAll() {
    for (const id of this.items.keys()) this.cancel(id)
  }
}
