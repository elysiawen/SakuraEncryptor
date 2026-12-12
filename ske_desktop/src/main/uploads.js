/**
 * Upload queue: encrypt locally, then push the container to AList.
 *
 * Same shape as the encryption and download queues — `add` returns instantly,
 * a couple of workers run, progress is pushed to the renderer — because the UI
 * already knows how to read that.
 *
 * Order matters: a plaintext file never reaches the server. With `encrypt` on,
 * the container is written to a temp file first and only that file is uploaded;
 * the temp file is removed whichever way the job ends. With `encrypt` off the
 * user asked for a plain upload, which is exactly what the web client offers
 * for trees shared with clients that cannot decrypt.
 *
 * An upload has two transfer halves and they are reported separately:
 *
 *  - `sentBytes`   bytes the server has taken delivery of (our own socket);
 *  - `storedBytes` bytes the server reports having written to the storage
 *                  backend, or `null` when it cannot tell us.
 *
 * The second one is the slow half on a rate-limited server, because AList
 * relays the body to the driver instead of storing it locally — which is why
 * "upload finished" and "file is in the cloud" are not the same moment.
 */
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import { t } from './i18n.js'
import os from 'node:os'
import path from 'node:path'
import { MULTIPART_MIN_BYTES } from './remote-client.js'
import { mimeFor } from './media-router.js'
import { encryptName } from './ske-names.js'
import { encryptFile } from './ske-writer.js'
import { inspectVideo, isVideoFile } from './streamability.js'
import { makeThumbnail } from './thumbnails.js'
import { transcodeToStreamable } from './transcode.js'
import { safeSegment } from './fs-names.js'

/**
 * Two at a time, like the other queues: AES-GCM saturates a core and the rest
 * is network, so more workers mostly make the progress bars lie.
 */
const DEFAULT_CONCURRENT = 2
const EMIT_INTERVAL_MS = 150

/**
 * Limits for expanding a dropped folder.
 *
 * The walk happens before the confirmation dialog, so it has to stay bounded: a
 * folder that turns out to be a whole disk must produce a report, not a frozen
 * window. A tree larger than this is truncated and the caller says so — files
 * are never dropped silently.
 */
const PREPARE_MAX_FILES = 5000
const PREPARE_MAX_DEPTH = 24

/** Files a dropped folder carries that are never worth uploading. */
const IGNORED_NAMES = new Set(['desktop.ini', 'thumbs.db', '.ds_store'])

/**
 * How many videos are probed at once.
 *
 * `inspectVideo` spawns ffprobe per file. Serially, a folder of thirty videos
 * would hold the dialog for a minute; a handful at a time gets the same answer
 * without turning the machine into a process launcher.
 */
const INSPECT_CONCURRENCY = 4

/** Stored path for an upload: no double slash when the folder is the root. */
function joinStoredPath(base, name) {
  const left = String(base || '').replace(/\/+$/, '')
  const right = String(name || '').replace(/^\/+/, '')
  return `${left}/${right}`.replace(/\/{2,}/g, '/') || '/'
}

/**
 * The relative folder a file inside a dropped folder keeps on the server.
 *
 * Segments may not climb out of the destination: `..` and a separator would let
 * a crafted name write somewhere the user never picked. Display-legal names
 * (a colon from a Linux file, say) are kept as they are — the source file
 * exists with that name, and the storage accepts it.
 */
function relativeDir(value) {
  const parts = String(value || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
  for (const part of parts) {
    if (part === '.' || part === '..' || part.includes('\u0000')) {
      throw new Error(t('errors.uploadPathInvalid'))
    }
  }
  return parts.join('/')
}

export class UploadQueue {
  /**
   * @param {object} options
   * @param {import('./cloud.js').CloudService} options.cloud
   * @param {import('./transfer-history.js').TransferHistory} [options.history]
   * @param {import('./pending-uploads.js').PendingUploads} [options.pending]
   * @param {(jobs: object[]) => void} [options.onUpdate]
   * @param {string} [options.tempDir] where containers are staged before upload
   * @param {string} [options.payloadDir] where a chunked upload's container is
   *   kept while it can still be resumed; must outlive the process
   */
  constructor({
    cloud,
    history,
    pending,
    onUpdate,
    maxConcurrent = DEFAULT_CONCURRENT,
    tempDir = '',
    payloadDir = '',
  } = {}) {
    this.cloud = cloud
    this.history = history
    // Not `pending`, which is the ready list in every other queue here: this one
    // is the on-disk record of uploads the server is still writing.
    this.pendingUploads = pending
    this.onUpdate = onUpdate
    this.maxConcurrent = Math.max(1, maxConcurrent)
    this.tempDir = tempDir || path.join(os.tmpdir(), 'ske-upload')
    this.payloadDir = payloadDir || path.join(os.tmpdir(), 'ske-upload-payloads')
    this.jobs = new Map()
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

  /** Public shape: file names and progress, never a password or a local path. */
  snapshot() {
    return [...this.jobs.values()].map((job) => ({
      id: job.id,
      name: job.name,
      dir: job.dir,
      encrypt: job.encrypt,
      /** Which account owns the file, and what it is called there. */
      profileId: job.profileId || '',
      remoteName: job.remoteName || '',
      status: job.status,
      phase: job.phase,
      totalBytes: job.totalBytes,
      uploadBytes: job.uploadBytes,
      encryptRatio: job.encryptRatio,
      /** Whether this row was re-encoded, and how far that got. */
      transcoded: !!job.transcoded,
      transcodeRatio: job.transcodeRatio || 0,
      sentBytes: job.sentBytes,
      storedBytes: job.storedBytes,
      error: job.error,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    }))
  }

  /**
   * Put settled rows back after a restart. See [DownloadQueue.restore].
   */
  restore(records = []) {
    for (const record of records) {
      if (!record?.id || this.jobs.has(record.id)) continue
      this.jobs.set(record.id, {
        id: record.id,
        sessionId: '',
        dir: record.dir || '/',
        name: record.name || '',
        srcPath: '',
        encrypt: !!record.encrypt,
        profileId: record.profileId || '',
        remoteName: record.remoteName || '',
        // A settled row is not going to upload anything: nothing to talk to.
        target: null,
        status: ['done', 'failed', 'cancelled'].includes(record.status) ? record.status : 'failed',
        phase: record.phase || 'uploading',
        totalBytes: record.totalBytes || 0,
        uploadBytes: record.uploadBytes || 0,
        encryptRatio: record.encryptRatio || 0,
        sentBytes: record.sentBytes || 0,
        storedBytes: Number.isFinite(record.storedBytes) ? record.storedBytes : null,
        error: record.error || '',
        startedAt: record.startedAt || 0,
        finishedAt: record.finishedAt || 0,
      })
    }
    if (records.length) this.#scheduleEmit()
  }

  /**
   * What survives a restart.
   *
   * Deliberately not the job: `srcPath` is a local path the history never
   * shows, and `target` carries a password. Listing the fields is what keeps a
   * later addition to the job from being persisted by accident.
   */
  #record(job) {
    return {
      kind: 'upload',
      id: job.id,
      name: job.name,
      dir: job.dir,
      encrypt: job.encrypt,
      // Enough to find the file on the server again: the account, and the name
      // it was stored under. Without them a finished row cannot be cleaned up.
      profileId: job.profileId || '',
      remoteName: job.remoteName || '',
      status: job.status,
      phase: job.phase,
      totalBytes: job.totalBytes,
      uploadBytes: job.uploadBytes,
      encryptRatio: job.encryptRatio,
      sentBytes: job.sentBytes,
      storedBytes: job.storedBytes,
      error: job.error,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    }
  }

  #remember(job) {
    this.history?.remember(this.#record(job))
  }

  /**
   * Keep the on-disk row in step with the job.
   *
   * Written before the body moves as well as when the task id arrives: the
   * first version says "this file was never delivered" when the next launch
   * finds it, the second is what makes the upload recoverable at all.
   *
   * Two shapes come out of here. A chunked upload is tracked as `chunk` from the
   * start, because the container itself is kept and a restart sends the rest of
   * it; everything else becomes a `task` once the server hands back an id.
   */
  #track(job) {
    if (!this.pendingUploads || !job.target) return
    this.pendingUploads.upsert({
      id: job.id,
      profileId: job.target.profileId || '',
      dir: job.dir,
      name: job.name,
      encrypt: job.encrypt,
      mode: job.payloadPath ? 'chunk' : 'task',
      taskId: job.taskId || '',
      remoteName: job.remoteName || '',
      /** Stored folder, so a resumed chunk lands back in the same tree. */
      storedDir: job.storedDir || '',
      payloadPath: job.payloadPath || '',
      phase: job.phase,
      totalBytes: job.totalBytes,
      uploadBytes: job.uploadBytes,
      sentBytes: job.sentBytes,
      startedAt: job.startedAt,
      updatedAt: Date.now(),
    })
  }

  /**
   * Whether this upload will be chunked, in which case its container has to be
   * kept: the server only has some of the chunks after a crash, not the file.
   */
  #isChunked(job, target) {
    return Boolean(target?.client?.supportsMultipartUpload) && job.uploadBytes >= MULTIPART_MIN_BYTES
  }

  /**
   * Park the container where a later launch can read it.
   *
   * An encrypted container lives in `tempDir` and is ours, so a rename is
   * enough; a plain upload's source belongs to the user and is copied instead.
   */
  async #keepPayload(sourcePath, job, { move = false } = {}) {
    await fsp.mkdir(this.payloadDir, { recursive: true })
    const target = path.join(this.payloadDir, `${job.id}.payload`)
    if (move) {
      try {
        await fsp.rename(sourcePath, target)
        return target
      } catch {
        // Different volume: fall through to a copy.
      }
    }
    await fsp.copyFile(sourcePath, target)
    return target
  }

  /**
   * Put a still-running server task back into the queue.
   *
   * The job never runs `#run`: there is nothing left to encrypt or send — the
   * only thing missing is someone watching the server finish. It arrives as
   * `running` with a controller of its own, because cancelling it still has to
   * reach the server.
   *
   * @returns {{ job: object, signal: AbortSignal }}
   */
  adopt(entry) {
    const job = {
      id: entry.id,
      sessionId: '',
      dir: entry.dir || '/',
      name: entry.name || '',
      srcPath: '',
      encrypt: !!entry.encrypt,
      target: null,
      profileId: entry.profileId || '',
      taskId: entry.taskId || '',
      remoteName: entry.remoteName || '',
      status: 'running',
      phase: 'storing',
      totalBytes: entry.totalBytes || 0,
      uploadBytes: entry.uploadBytes || 0,
      encryptRatio: 1,
      sentBytes: entry.uploadBytes || 0,
      storedBytes: null,
      error: '',
      startedAt: entry.startedAt || Date.now(),
      finishedAt: 0,
    }
    this.jobs.set(job.id, job)

    const controller = new AbortController()
    this.controllers.set(job.id, controller)
    this.#scheduleEmit()
    return { job, signal: controller.signal }
  }

  /**
   * Put a chunked upload back into the queue after a restart.
   *
   * Nothing is on the server that can be watched: only some of the chunks made
   * it, so the job resumes by sending the rest of the container [entry] points
   * at. It arrives as `running` with a controller of its own, because
   * cancelling it still has to stop the transfer.
   *
   * @returns {{ job: object, signal: AbortSignal }}
   */
  adoptChunk(entry) {
    const job = {
      id: entry.id,
      sessionId: '',
      dir: entry.dir || '/',
      name: entry.name || '',
      srcPath: '',
      encrypt: !!entry.encrypt,
      target: null,
      profileId: entry.profileId || '',
      taskId: '',
      remoteName: entry.remoteName || entry.name || '',
      payloadPath: entry.payloadPath || '',
      storedDir: entry.storedDir || '',
      status: 'running',
      phase: 'uploading',
      totalBytes: entry.totalBytes || 0,
      uploadBytes: entry.uploadBytes || entry.totalBytes || 0,
      encryptRatio: 1,
      sentBytes: 0,
      storedBytes: null,
      error: '',
      startedAt: entry.startedAt || Date.now(),
      finishedAt: 0,
    }
    this.jobs.set(job.id, job)

    const controller = new AbortController()
    this.controllers.set(job.id, controller)
    this.#scheduleEmit()
    return { job, signal: controller.signal }
  }

  /**
   * Send the rest of a chunked upload whose container survived the restart.
   *
   * The server only reuses a half-finished session when the init request
   * carries a matching content hash; this client does not compute one, so the
   * second attempt usually opens a new session and the chunks go out again from
   * the first. Either way the upload continues by itself, which is what the row
   * and the kept container are for.
   */
  async resumeChunk(job, client, { signal } = {}) {
    try {
      // The stored folder is what the container was encrypted for; `job.dir` is
      // the plain one and only a fallback for rows written before it was kept.
      const remoteDir = job.storedDir || job.dir
      await client.upload(joinStoredPath(remoteDir, job.remoteName), job.payloadPath, {
        signal,
        onProgress: (progress) => {
          if (!progress) return
          if (progress.phase) job.phase = progress.phase
          if (Number.isFinite(progress.sent)) {
            job.sentBytes = Math.min(job.uploadBytes, Math.max(job.sentBytes, progress.sent))
          }
          if (progress.stored === null) job.storedBytes = null
          else if (Number.isFinite(progress.stored)) {
            job.storedBytes = Math.min(job.uploadBytes, Math.max(job.storedBytes || 0, progress.stored))
          }
          this.#scheduleEmit()
        },
      })
      await this.finishRestored(job, signal?.aborted ? 'cancelled' : 'done')
    } catch (err) {
      await this.finishRestored(job, signal?.aborted ? 'cancelled' : 'failed', err.message)
    }
  }

  /** Close out a row that cannot be resumed at all, so the user is told why. */
  failPending(entry, message) {
    const now = Date.now()
    const job = {
      id: entry.id,
      sessionId: '',
      dir: entry.dir || '/',
      name: entry.name || '',
      srcPath: '',
      encrypt: !!entry.encrypt,
      target: null,
      taskId: entry.taskId || '',
      remoteName: entry.remoteName || '',
      payloadPath: '',
      status: 'failed',
      phase: 'uploading',
      totalBytes: entry.totalBytes || 0,
      uploadBytes: entry.uploadBytes || 0,
      encryptRatio: 1,
      sentBytes: entry.sentBytes || 0,
      storedBytes: null,
      error: message,
      startedAt: entry.startedAt || now,
      finishedAt: now,
    }
    this.jobs.set(job.id, job)
    this.pendingUploads?.remove(entry.id)
    this.#remember(job)
    this.#scheduleEmit()
  }

  /** Progress reported by someone else's watcher (a resumed upload). */
  touch() {
    this.#scheduleEmit()
  }

  /**
   * Drop one settled row, and its line in the history with it.
   *
   * The file itself is untouched — that is what `cloud.removeStored` is for, and
   * keeping the two apart is what lets the page offer "record only".
   *
   * @returns {boolean} whether a row was there to drop
   */
  forget(id) {
    const job = this.jobs.get(id)
    if (!job) return false
    if (job.status === 'queued' || job.status === 'running') return false
    this.jobs.delete(id)
    this.history?.forget('upload', [id])
    this.#scheduleEmit()
    return true
  }

  /**
   * Drop kept containers nothing points at any more.
   *
   * A crash between "the upload finished" and "the row was removed" leaves one
   * behind, and it can be gigabytes; this runs once per launch, before the
   * queue has any job of its own.
   *
   * @returns {Promise<number>} how many files were removed
   */
  async sweepPayloads() {
    let names = []
    try {
      names = await fsp.readdir(this.payloadDir)
    } catch {
      return 0
    }
    const kept = new Set(
      (this.pendingUploads?.entries() || []).map((entry) => entry.payloadPath).filter(Boolean),
    )
    let removed = 0
    for (const name of names) {
      if (!name.endsWith('.payload')) continue
      const full = path.join(this.payloadDir, name)
      if (kept.has(full)) continue
      if (this.jobs.has(name.slice(0, -'.payload'.length))) continue
      await fsp.rm(full, { force: true }).catch(() => {})
      removed += 1
    }
    return removed
  }

  /** Close out a resumed job the way `#run` would have. */
  finishRestored(job, status, error = '') {
    this.controllers.delete(job.id)
    job.status = status
    job.error = error
    job.finishedAt = Date.now()
    if (status === 'done') {
      job.sentBytes = job.uploadBytes
      job.storedBytes = job.uploadBytes
    }
    // The kept container has done its job either way; a failed job is not
    // retried from it, and leaving it behind would only fill the disk.
    const cleanup = job.payloadPath
      ? fsp.rm(job.payloadPath, { force: true }).catch(() => {})
      : Promise.resolve()
    job.payloadPath = ''
    this.pendingUploads?.remove(job.id)
    this.#remember(job)
    this.#scheduleEmit()
    return cleanup
  }

  /**
   * Turn dropped paths into upload candidates.
   *
   * A drop hands the renderer `File` objects and nothing else, and a dropped
   * folder arrives as a single bare path. Expanding it belongs here: the walk
   * needs real stat calls, and keeping the shape means carrying a relative
   * `dir` per file instead of flattening the tree into the destination.
   *
   * Symlinks and junctions are skipped, never followed — a link back into a
   * parent would otherwise walk forever. A tree larger than the limits above is
   * truncated — the walk stops there — and `truncated` tells the UI why.
   *
   * @param {string[]} paths
   * @returns {Promise<{ files: object[], skipped: number, truncated: boolean, limit: number }>}
   */
  async prepare(paths = []) {
    const found = { files: [], skipped: 0, truncated: false, limit: PREPARE_MAX_FILES }
    const seen = new Set()

    for (const value of Array.isArray(paths) ? paths : []) {
      if (typeof value !== 'string' || !value) continue
      // The cap is a stop sign, not a filter: once it is reached the rest of
      // the drop is left alone, so a whole disk cannot be walked to count it.
      if (found.truncated) break

      let stat
      try {
        stat = await fsp.lstat(value)
      } catch {
        found.skipped += 1
        continue
      }

      if (stat.isSymbolicLink()) {
        found.skipped += 1
        continue
      }
      if (stat.isFile()) {
        if (!this.#rememberFile(found, { path: value, name: path.basename(value), size: stat.size, dir: '' })) {
          break
        }
        continue
      }
      if (stat.isDirectory()) {
        // The dropped folder keeps its own name: dragging a folder into the
        // library should create that folder, not pour its contents loose.
        await this.#walkFolder(value, [safeSegment(path.basename(value))], found, seen)
        continue
      }
      found.skipped += 1
    }

    return found
  }

  /** Depth-first walk of one dropped folder, keeping its relative path. */
  async #walkFolder(dir, segments, found, seen) {
    if (found.truncated) return
    if (segments.length > PREPARE_MAX_DEPTH) {
      found.skipped += 1
      return
    }

    // A junction is not always reported as a symlink; the real path is what
    // keeps two names for one folder from being walked twice.
    let real = ''
    try {
      real = await fsp.realpath(dir)
    } catch {
      found.skipped += 1
      return
    }
    if (seen.has(real)) return
    seen.add(real)

    let entries = []
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      found.skipped += 1
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))

    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        found.skipped += 1
        continue
      }
      if (IGNORED_NAMES.has(entry.name.toLowerCase())) continue

      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await this.#walkFolder(full, [...segments, safeSegment(entry.name)], found, seen)
        continue
      }
      if (!entry.isFile()) {
        found.skipped += 1
        continue
      }

      let stat
      try {
        stat = await fsp.stat(full)
      } catch {
        found.skipped += 1
        continue
      }
      if (
        !this.#rememberFile(found, {
          path: full,
          name: entry.name,
          size: stat.size,
          dir: segments.join('/'),
        })
      ) {
        return
      }
    }
  }

  /**
   * Add one candidate unless the batch is at its cap.
   *
   * @returns {boolean} false once there is no room left, which stops the walk.
   */
  #rememberFile(found, file) {
    if (found.files.length >= PREPARE_MAX_FILES) {
      found.truncated = true
      return false
    }
    found.files.push(file)
    return true
  }

  /**
   * Queue a batch for one folder.
   *
   * `transcode` is the answer the user gave when the pre-upload check found a
   * video that cannot stream as-is: `'auto'` (transcode the ones that need it),
   * `'off'` (upload untouched) or `null` (nobody asked — see `#run`). The check
   * itself runs here so a batch is never queued with a verdict the UI has not
   * already shown.
   *
   * `covers` maps a source path to a user-chosen cover image. Each row is one
   * file, so a batch can carry a different cover per video; the workbench's
   * rule applies here too — video only, because a still image is its own
   * preview and a cover would only replace it with another picture.
   *
   * @param {{ sessionId: string, path?: string, files?: ({ path: string, name?: string, dir?: string } | string)[], encrypt?: boolean, transcode?: 'auto'|'off'|null, verdicts?: Record<string, object>, covers?: Record<string, string> }} input
   */
  add({
    sessionId,
    path: plainPath = '/',
    files = [],
    encrypt = true,
    transcode = null,
    verdicts = null,
    covers = null,
  } = {}) {
    const list = (Array.isArray(files) ? files : [])
      .map((file) => (typeof file === 'string' ? { path: file } : file))
      .filter((file) => file?.path)
    if (!list.length) throw new Error(t('errors.noFiles'))

    // Reject a cover that does not belong to the batch before any job exists:
    // a stale path must not silently become "no cover" or attach to the wrong
    // file, and a still image has no frame to replace.
    if (covers && typeof covers === 'object') {
      for (const [srcPath, coverPath] of Object.entries(covers)) {
        if (!coverPath) continue
        if (!list.some((file) => file.path === srcPath)) {
          throw new Error(t('errors.coverFileUnknown'))
        }
        if (!isVideoFile(srcPath)) throw new Error(t('errors.coverVideoOnly'))
      }
    }

    // Resolve once per batch: it validates the session and fails before any
    // job is created, so the UI never shows rows that can only fail.
    const target = this.cloud.uploadTarget(sessionId, plainPath)
    if (encrypt && !target.password) {
      throw new Error(t('errors.profileNoMediaPasswordUpload'))
    }

    // Resolve every relative folder before any job exists: a bad path has to
    // fail the whole batch, not leave half of it queued with no pump running.
    const entries = list.map((file) => ({ file, dirRel: relativeDir(file.dir) }))

    const created = entries.map(({ file, dirRel }) => {
      // A file that came out of a dropped folder keeps that folder's shape on
      // the server; a single file has no relative part.
      const job = {
        id: crypto.randomBytes(6).toString('hex'),
        sessionId,
        dir: dirRel ? joinStoredPath(plainPath, dirRel) : plainPath,
        /** Path inside the destination, '' for a file dropped on its own. */
        dirRel,
        name: file.name || path.basename(file.path),
        srcPath: file.path,
        encrypt: !!encrypt,
        target: { ...target },
        /**
         * Transcoding state.
         *
         * `transcode` is the user's answer; `verdict` is the probe result the
         * UI already showed them. When the caller supplies a verdict the check
         * is not repeated — probing is a subprocess per file and the answer
         * cannot have changed in the seconds since the dialog opened.
         */
        transcode,
        verdict: verdicts?.[file.path] || null,
        /** Cover image for this file, or null to sample a frame. */
        coverPath: covers?.[file.path] || null,
        transcoded: false,
        transcodeRatio: 0,
        /** Server-side task id, once AList has queued the storage write. */
        taskId: '',
        /** Chunked uploads: the name on the server and the kept container. */
        remoteName: '',
        payloadPath: '',
        /** Where the bytes land, resolved once the remote folders exist. */
        storedDir: '',
        status: 'queued',
        phase: 'encrypting',
        totalBytes: 0, // source file size
        uploadBytes: 0, // container size, i.e. what actually goes over the wire
        encryptRatio: 0,
        sentBytes: 0,
        storedBytes: null, // null: the server does not report the cloud write
        error: '',
        startedAt: 0,
        finishedAt: 0,
      }
      this.jobs.set(job.id, job)
      this.pending.push(job)
      return job
    })

    this.#scheduleEmit()
    this.#pump()

    return { jobs: created.map((job) => ({ id: job.id, name: job.name, status: job.status })) }
  }

  /**
   * Probe a batch before it is queued.
   *
   * Returns one entry per video that cannot stream as it stands, so the dialog
   * can name the files and the reason. Non-video files are not probed at all —
   * there is nothing to ask about.
   *
   * Never throws for a broken file: an unreadable one comes back with reason
   * `unreadable`, which the dialog shows as "cannot tell" rather than silently
   * offering a transcode that would also fail.
   *
   * @param {(string|{path: string})[]} files
   * @param {{ onProgress?: (progress: { done: number, total: number }) => void, signal?: AbortSignal }} [options]
   * @returns {Promise<{ checked: number, blocked: object[], videos: string[], verdicts: Record<string, object>, cancelled: boolean }>}
   */
  async inspect(files = [], { onProgress = null, signal = null } = {}) {
    const paths = (Array.isArray(files) ? files : [])
      .map((file) => (typeof file === 'string' ? file : file?.path))
      .filter(Boolean)

    /** Every video in the batch, so the dialog knows which rows can carry a cover. */
    const videos = paths.filter((filePath) => isVideoFile(filePath))
    const blocked = new Array(videos.length).fill(null)
    /**
     * What was measured, keyed by path, so the queue does not probe again.
     *
     * A streamable file only needs the one flag; the full verdict is kept for
     * the ones that will be re-encoded, because that is what the transcoder
     * needs to decide what to do with them.
     */
    const verdicts = {}
    let checked = 0
    let done = 0
    let cursor = 0

    /**
     * A handful of probes in flight, results written back by index so the list
     * keeps the batch order. `signal` is checked between files rather than
     * inside one: ffprobe owns its own timeout, and a skip only has to stop the
     * queue behind it.
     */
    const worker = async () => {
      for (;;) {
        if (signal?.aborted) return
        const index = cursor
        cursor += 1
        if (index >= videos.length) return

        const filePath = videos[index]
        let verdict
        try {
          verdict = await inspectVideo(filePath)
        } catch {
          // A missing ffprobe is an install problem, not a property of the file:
          // the upload still works, it just cannot be checked or transcoded.
          done += 1
          onProgress?.({ done, total: videos.length })
          continue
        }
        checked += 1
        verdicts[filePath] = verdict.streamable ? { streamable: true } : verdict
        if (!verdict.streamable) {
          blocked[index] = {
            path: filePath,
            name: path.basename(filePath),
            reason: verdict.reason,
            /** `'fatal'` will not play; `'degraded'` plays but seeks slowly. */
            severity: verdict.severity,
            container: verdict.container,
            videoCodec: verdict.videoCodec,
            audioCodec: verdict.audioCodec,
            /** Measured keyframe interval, so the dialog can say how far apart. */
            gopSec: verdict.gopSec || 0,
            gopKnown: !!verdict.gopKnown,
            faststart: verdict.faststart,
            fragmented: !!verdict.fragmented,
            sizeBytes: verdict.sizeBytes,
            durationSec: verdict.durationSec,
            width: verdict.width || 0,
            height: verdict.height || 0,
            /** Whether a transcode could actually fix this one. */
            fixable: verdict.reason !== 'unreadable' && verdict.reason !== 'no-video',
            verdict,
          }
        }
        done += 1
        onProgress?.({ done, total: videos.length })
      }
    }

    const workers = Math.min(INSPECT_CONCURRENCY, videos.length)
    await Promise.all(Array.from({ length: workers }, worker))

    return {
      checked,
      blocked: blocked.filter(Boolean),
      videos,
      verdicts,
      cancelled: !!signal?.aborted,
    }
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

    const controller = new AbortController()
    this.controllers.set(job.id, controller)
    this.#scheduleEmit()

    const target = job.target
    let temp = ''
    let sourcePath = job.srcPath
    let uploadName = job.name
    /** Set when this job transcoded; removed in the finally block. */
    let transcodedTemp = ''

    try {
      const stat = await fsp.stat(job.srcPath)
      if (!stat.isFile()) throw new Error(t('errors.notAFile'))
      job.totalBytes = stat.size
      job.uploadBytes = stat.size

      // A file that came out of a dropped folder keeps its folder on the
      // server, and the chain has to exist before anything is written into it.
      // Done before transcoding, so a folder the server refuses fails the job
      // before an expensive re-encode.
      if (job.dirRel) {
        job.storedDir = await this.cloud.ensureUploadDir(job.sessionId, job.dir, {
          encrypt: job.encrypt,
        })
      } else {
        job.storedDir = target.dir
      }

      // Transcode first, so everything downstream (preview, encryption, the
      // bytes on the wire) works on the streamable file. The verdict was taken
      // when the batch was queued; if the caller did not supply one and the
      // user did not decline, probe now.
      const wantsTranscode = job.transcode !== 'off' && isVideoFile(job.srcPath)
      if (wantsTranscode) {
        job.phase = 'inspecting'
        this.#scheduleEmit()

        let verdict = job.verdict
        if (!verdict) {
          try {
            verdict = await inspectVideo(job.srcPath)
          } catch {
            // No ffprobe: upload as-is rather than failing the job.
            verdict = null
          }
        }
        // `null` transcode means nobody was asked, so only fix it when the user
        // explicitly said `'auto'`. A plain upload that happens to be a
        // streamable video must not start re-encoding on its own.
        //
        // Both severities are fixable — a re-mux is cheap and a re-encode is
        // what the user agreed to — but `unreadable` and `no-video` are not.
        const shouldFix = verdict && !verdict.streamable &&
          job.transcode === 'auto' && verdict.reason !== 'unreadable' &&
          verdict.reason !== 'no-video'

        if (shouldFix) {
          job.phase = 'transcoding'
          job.transcodeRatio = 0
          this.#scheduleEmit()

          await fsp.mkdir(this.tempDir, { recursive: true })
          transcodedTemp = path.join(this.tempDir, `${job.id}.mp4`)
          await transcodeToStreamable({
            src: job.srcPath,
            dst: transcodedTemp,
            verdict,
            durationSec: verdict.durationSec || 0,
            signal: controller.signal,
            onProgress: (ratio) => {
              job.transcodeRatio = ratio
              this.#scheduleEmit()
            },
          })
          if (controller.signal.aborted) throw new Error(t('errors.cancelled'))

          job.transcodeRatio = 1
          job.transcoded = true
          sourcePath = transcodedTemp
          // The stored name keeps the source's stem but the container is now
          // MP4; leaving `.mkv` on it would misdescribe the bytes.
          uploadName = `${path.basename(job.name, path.extname(job.name))}.mp4`
        }
      }

      const uploadStat = await fsp.stat(sourcePath)
      job.totalBytes = uploadStat.size

      if (job.encrypt) {
        job.phase = 'encrypting'
        // Keep the plaintext name for the container metadata: `uploadName` is
        // about to become the stored ciphertext token.
        const plainName = uploadName
        uploadName = `${encryptName(uploadName, target.nameKey)}.ske`
        await fsp.mkdir(this.tempDir, { recursive: true })
        temp = path.join(this.tempDir, `${job.id}.ske`)

        // Same preview the local encryptor embeds, so an uploaded image gets a
        // tile without any extra round trip. A chosen cover replaces the
        // sampled frame, exactly like the encryption workbench.
        const thumbnail = await makeThumbnail(sourcePath, { coverPath: job.coverPath })
        await encryptFile({
          src: sourcePath,
          dst: temp,
          password: target.password,
          thumbnail,
          // The source may be a transcoded `<job>.mp4`; the container should
          // still carry the name the user recognised when queueing the upload.
          meta: {
            name: plainName,
            mime: mimeFor(plainName),
            size: uploadStat.size,
          },
          signal: controller.signal,
          onProgress: (processed) => {
            job.encryptRatio = Math.min(1, processed / Math.max(1, uploadStat.size))
            this.#scheduleEmit()
          },
        })
        job.encryptRatio = 1
        sourcePath = temp
        // The container carries a header, the preview envelope and a 16-byte tag
        // per MiB, so the transfer is measured against its own size instead of
        // the source's — otherwise the bar would finish slightly past 100%.
        job.uploadBytes = (await fsp.stat(temp)).size
      } else {
        job.uploadBytes = uploadStat.size
      }

      // Enough to find this file on the server later: the account that owns it
      // and the name it was stored under (a ciphertext token when encrypting).
      job.profileId = target?.profileId || job.profileId || ''
      job.remoteName = uploadName

      // A chunked upload is the only kind the next launch can finish on its
      // own, and only while the container still exists — `tempDir` is not a
      // promise, so the bytes move to [payloadDir] before the first chunk goes
      // out. A plain upload's source is copied, never moved.
      if (this.#isChunked(job, target)) {
        job.payloadPath = await this.#keepPayload(sourcePath, job, { move: job.encrypt })
        // Send from the kept copy, so what a restart would resend is exactly
        // what this attempt sent.
        sourcePath = job.payloadPath
      }

      job.phase = 'uploading'
      this.#scheduleEmit()
      // Written before the body moves: for a chunked upload this is the row
      // that makes a crash survivable, for the rest it says "not delivered yet".
      this.#track(job)

      await target.client.upload(joinStoredPath(job.storedDir || target.dir, uploadName), sourcePath, {
        signal: controller.signal,
        onProgress: (progress) => {
          if (!progress) return
          // A downgraded retry re-sends the whole file: start the two counters
          // over instead of leaving the bar parked where the last attempt died.
          if (progress.restart) {
            job.sentBytes = 0
            job.storedBytes = null
          }
          if (progress.phase) job.phase = progress.phase
          // From here the server owns the write, and this id is what lets the
          // next launch pick it up.
          if (progress.taskId) job.taskId = progress.taskId
          if (progress.taskId || progress.restart) this.#track(job)
          if (Number.isFinite(progress.sent)) {
            job.sentBytes = Math.min(job.uploadBytes, Math.max(job.sentBytes, progress.sent))
          }
          // `null` means "the server does not say", which is not zero: the UI
          // shows the waiting state rather than a stalled dark segment.
          if (progress.stored === null) job.storedBytes = null
          else if (Number.isFinite(progress.stored)) {
            job.storedBytes = Math.min(job.uploadBytes, Math.max(job.storedBytes || 0, progress.stored))
          }
          this.#scheduleEmit()
        },
      })

      if (controller.signal.aborted) throw new Error(t('errors.cancelled'))
      job.sentBytes = job.uploadBytes
      job.storedBytes = job.uploadBytes
      job.status = 'done'
    } catch (err) {
      job.status = controller.signal.aborted ? 'cancelled' : 'failed'
      job.error = err.message
    } finally {
      this.controllers.delete(job.id)
      if (temp) await fsp.rm(temp, { force: true }).catch(() => {})
      // A transcoded intermediate is never the user's file: drop it whether the
      // job succeeded, failed or was cancelled.
      if (transcodedTemp) await fsp.rm(transcodedTemp, { force: true }).catch(() => {})
      if (job.payloadPath) {
        await fsp.rm(job.payloadPath, { force: true }).catch(() => {})
        job.payloadPath = ''
      }
      // Resolved either way — done, failed or cancelled: nothing is in flight
      // on the server that the next launch should look for.
      this.pendingUploads?.remove(job.id)
      // The credentials have served their purpose; do not keep them alive in a
      // finished row.
      job.target = null
      target.password = ''
      job.finishedAt = Date.now()
      this.#remember(job)
      this.#scheduleEmit()
    }
  }

  cancel(id) {
    const job = this.jobs.get(id)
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
    for (const [id, job] of this.jobs) {
      if (['done', 'failed', 'cancelled'].includes(job.status)) {
        this.jobs.delete(id)
        cleared.push(id)
      }
    }
    // The history is what makes them come back on the next launch.
    this.history?.forget('upload', cleared)
    this.#scheduleEmit()
    return this.snapshot()
  }

  cancelAll() {
    for (const id of this.jobs.keys()) this.cancel(id)
  }
}
