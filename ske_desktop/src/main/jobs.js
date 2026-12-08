/**
 * Encryption job queue.
 *
 * Two jobs run at a time by design: AES-GCM is fast, and the bottleneck is
 * normally disk or ffmpeg, so more parallelism mostly makes the UI jittery.
 *
 * Long directories are scanned first so the progress bar has a real denominator
 * instead of jumping around as files are discovered.
 */
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import { t } from './i18n.js'
import path from 'node:path'
import { encryptName } from './ske-names.js'
import { encryptFile } from './ske-writer.js'
import { inspectVideo, isVideoFile } from './streamability.js'
import { makeThumbnail } from './thumbnails.js'

/**
 * Two jobs at a time is the sweet spot on desktop: AES-GCM saturates a core but
 * the rest of the time is disk and ffmpeg, and more workers mostly make the UI
 * jittery. Exposed as an option so tests can pin it to 1.
 */
const DEFAULT_CONCURRENT = 2
const EMIT_INTERVAL_MS = 150

/** Build the output plan for one source (file or folder). */
async function buildPlan(srcPath, destDir, nameKey) {
  const stat = await fsp.stat(srcPath)

  if (stat.isFile()) {
    return {
      kind: 'file',
      dirs: [],
      files: [
        {
          src: srcPath,
          dst: path.join(destDir, `${encryptName(path.basename(srcPath), nameKey)}.ske`),
          size: stat.size,
        },
      ],
      totalBytes: stat.size,
    }
  }

  if (!stat.isDirectory()) throw new Error(t('errors.filesOrFoldersOnly'))

  const files = []
  const dirs = []
  // The folder itself is part of the encrypted tree, so `电影/2024` keeps its
  // shape after encryption instead of collapsing into the output directory.
  const outRoot = path.join(destDir, encryptName(path.basename(srcPath), nameKey))
  dirs.push(outRoot)

  async function walk(dir, outDir) {
    const entries = await fsp.readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const abs = path.join(dir, entry.name)
      const token = encryptName(entry.name, nameKey)

      if (entry.isDirectory()) {
        const next = path.join(outDir, token)
        dirs.push(next)
        await walk(abs, next)
      } else if (entry.isFile()) {
        const info = await fsp.stat(abs)
        files.push({ src: abs, dst: path.join(outDir, `${token}.ske`), size: info.size })
      }
    }
  }

  await walk(srcPath, outRoot)

  return {
    kind: 'folder',
    dirs,
    files,
    totalBytes: files.reduce((sum, file) => sum + file.size, 0),
  }
}

export class JobQueue {
  /** @param {{ onUpdate?: (jobs: object[]) => void, maxConcurrent?: number }} options */
  constructor({ onUpdate, maxConcurrent = DEFAULT_CONCURRENT } = {}) {
    this.jobs = new Map()
    this.pending = []
    this.controllers = new Map()
    this.running = 0
    this.maxConcurrent = Math.max(1, maxConcurrent)
    this.onUpdate = onUpdate
    this.emitTimer = null
  }

  #scheduleEmit() {
    if (this.emitTimer) return
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null
      this.onUpdate?.(this.snapshot())
    }, EMIT_INTERVAL_MS)
  }

  /** Public shape: never leak the password to the renderer. */
  snapshot() {
    return [...this.jobs.values()].map((job) => ({
      id: job.id,
      kind: job.kind,
      name: job.name,
      status: job.status,
      totalBytes: job.totalBytes,
      doneBytes: job.doneBytes,
      totalFiles: job.totalFiles,
      doneFiles: job.doneFiles,
      currentFile: job.currentFile,
      error: job.error,
      destDir: job.destDir,
      /** Whether this job carries a user-chosen cover, for the queue row. */
      hasCover: job.hasCover,
      /**
       * Why this source will not stream, or null. Reported by the scan rather
       * than a dialog, and the job waits in `blocked` for an answer: encrypting
       * as-is is valid, and so is re-encoding first, but only the user knows
       * which they want.
       */
      streamIssue: job.streamIssue
        ? {
            reason: job.streamIssue.reason,
            severity: job.streamIssue.severity,
            container: job.streamIssue.container,
            videoCodec: job.streamIssue.videoCodec,
            audioCodec: job.streamIssue.audioCodec,
            gopSec: job.streamIssue.gopSec || 0,
            fragmented: !!job.streamIssue.fragmented,
          }
        : null,
      /** What the user chose for a blocked job: '' until they answer. */
      streamAction: job.streamAction,
      /** `transcoding` while the re-encode runs, so the row can say why. */
      phase: job.phase,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    }))
  }

  /**
   * Queue one source. Returns immediately; scanning happens in the background
   * and the job moves from `scanning` to `queued` when it is ready.
   *
   * `coverPath` is an optional image the user chose to use as the preview
   * instead of the automatic 30 % sample. It only applies when the source is a
   * single file: one cover cannot speak for a folder of videos, so a folder job
   * keeps sampling each file.
   */
  add({ srcPath, destDir, password, nameKey, thumbnails = true, coverPath = null, streamCheck = true }) {
    if (!srcPath || !destDir) throw new Error(t('errors.srcOrDestMissing'))
    if (!password) throw new Error(t('errors.noPassword'))

    const job = {
      id: crypto.randomBytes(6).toString('hex'),
      kind: 'file',
      name: path.basename(srcPath) || srcPath,
      srcPath,
      destDir,
      password,
      nameKey,
      thumbnails,
      coverPath,
      /**
       * Whether to probe the source for streamability while scanning.
       *
       * Done here rather than in a dialog because the answer is not a decision:
       * encryption works on any bytes, so nothing is blocked either way. The
       * queue row simply says what will not play, which is where the user is
       * already looking.
       */
      streamCheck,
      /** Populated by `#scan`: `{severity, reason, ...}` for an unplayable source. */
      streamIssue: null,
      /** `'encrypt'` or `'transcode'` once the user answers; empty while waiting. */
      streamAction: '',
      /** `'transcoding'` while a re-encode runs, so the row can say why. */
      phase: '',
      // Kept separately from `coverPath`, which is cleared when the job ends:
      // the queue row still has to say "this container got a custom cover".
      hasCover: !!coverPath,
      status: 'scanning',
      totalBytes: 0,
      doneBytes: 0,
      totalFiles: 0,
      doneFiles: 0,
      baseBytes: 0,
      currentFile: '',
      error: '',
      plan: null,
      startedAt: 0,
      finishedAt: 0,
    }

    this.jobs.set(job.id, job)
    this.#scheduleEmit()

    // Scan off the caller's stack so `add` stays instant for the UI.
    this.#scan(job).catch((err) => {
      job.status = 'failed'
      job.error = err.message
      job.finishedAt = Date.now()
      this.#scheduleEmit()
    })

    return { id: job.id, name: job.name, status: job.status }
  }

  async #scan(job) {
    try {
      const plan = await buildPlan(job.srcPath, job.destDir, job.nameKey)

      // Cancelling during the scan must win: otherwise the finished scan would
      // resurrect a job the user already dismissed.
      if (job.status === 'cancelled') return

      job.plan = plan
      job.kind = plan.kind
      job.totalBytes = plan.totalBytes
      job.totalFiles = plan.files.length
      // The cover only applies to a single file. Resolve that here, once the
      // plan is known, so the queue row never claims a cover the run will skip.
      job.hasCover = !!job.coverPath && plan.files.length === 1

      // Probe while still `scanning`, so the row can report the result the
      // moment it appears. Only the first video of a single-file job needs it:
      // a folder of mixed files has no one answer, and probing every file there
      // would double the scan time for a warning nobody can act on per row.
      if (job.streamCheck && plan.files.length === 1 && isVideoFile(job.srcPath)) {
        job.streamIssue = await this.#probeStream(job.srcPath)
        if (job.status === 'cancelled') return
        this.#scheduleEmit()

        // Found a problem: stop and let the user decide. Encrypting anyway is a
        // valid answer (local use, a player that handles it), and so is
        // re-encoding first — but only the user can pick, so the job parks in
        // `blocked` instead of guessing.
        if (job.streamIssue) {
          job.status = 'blocked'
          this.#scheduleEmit()
          return
        }
      }

      job.status = 'queued'
      this.pending.push(job)
      this.#scheduleEmit()
      this.#pump()    } catch (err) {
      if (job.status === 'cancelled') return
      job.status = 'failed'
      job.error = err.message
      job.finishedAt = Date.now()
      this.#scheduleEmit()
    }
  }

  /**
   * Probe one source and return the issue to show, or null when it is fine.
   *
   * Never throws: a missing ffprobe is an install problem, and the honest answer
   * there is "nothing to report" rather than failing a job that would otherwise
   * encrypt perfectly.
   */
  async #probeStream(filePath) {
    try {
      const verdict = await inspectVideo(filePath)
      if (verdict.streamable) return null
      // The full verdict is kept for the transcoder, which reads `gopSec`,
      // `fragmented` and the codecs to decide what it can copy. The snapshot
      // only exposes the subset the row renders.
      return verdict
    } catch {
      return null
    }
  }

  /**
   * Answer the question a `blocked` job is waiting on.
   *
   * `action`:
   *   `'encrypt'` — encrypt the source as it is. The container is valid and
   *                 plays in anything with the right codecs; only the browser
   *                 stream path is affected, and the user may not care.
   *   `'transcode'` — re-encode to a streamable MP4 first, then encrypt that.
   *                 Slow, but the result plays everywhere.
   *   `'cancel'` — drop the job.
   *
   * Returns the new snapshot, or throws when the job is not actually waiting.
   */
  chooseStreamAction(id, action) {
    const job = this.jobs.get(id)
    if (!job) throw new Error(t('errors.jobMissing'))
    if (job.status !== 'blocked') throw new Error(t('errors.jobNotWaiting'))

    if (action === 'cancel') {
      job.status = 'cancelled'
      job.finishedAt = Date.now()
      this.#scheduleEmit()
      return this.snapshot()
    }

    // Remember the choice on the job itself: `#run` reads it once the slot is
    // free, and the row keeps showing what was decided.
    job.streamAction = action === 'transcode' ? 'transcode' : 'encrypt'
    job.status = 'queued'
    this.pending.push(job)
    this.#scheduleEmit()
    this.#pump()
    return this.snapshot()
  }

  /**
   * Re-encode one file to a streamable MP4 and return the temporary path.
   *
   * The output goes beside the source (same volume, so no cross-device copy) in
   * a dotted name the cleanup pass can spot. The caller deletes it; this method
   * only reports where it wrote.
   */
  async #transcodeFor(file, job, controller) {
    const { transcodeToStreamable } = await import('./transcode.js')
    const dir = path.dirname(file.src)
    const base = path.basename(file.src, path.extname(file.src))
    const temp = path.join(dir, `.ske-transcode-${job.id}-${base}.mp4`)

    await transcodeToStreamable({
      src: file.src,
      dst: temp,
      verdict: job.streamIssue,
      durationSec: job.streamIssue?.durationSec || 0,
      signal: controller.signal,
      onProgress: (ratio) => {
        // Report the transcode inside the job's own byte range so the bar does
        // not sit at zero for the whole re-encode.
        job.doneBytes = job.baseBytes + Math.round(file.size * Math.min(1, Math.max(0, ratio)))
        this.#scheduleEmit()
      },
    })

    const stat = await fsp.stat(temp)
    return { path: temp, size: stat.size }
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

    try {
      // Create every folder first so empty directories survive encryption.
      for (const dir of job.plan.dirs) {
        await fsp.mkdir(dir, { recursive: true })
      }

      for (const file of job.plan.files) {
        if (controller.signal.aborted) throw new Error(t('errors.cancelled'))

        job.currentFile = path.basename(file.src)
        this.#scheduleEmit()

        // Re-encode before encrypting when the user asked for it. The source is
        // never touched: the transcode writes a temporary file next to it and
        // the container is built from that instead.
        let sourcePath = file.src
        let sourceSize = file.size
        if (job.streamAction === 'transcode' && job.streamIssue) {
          job.phase = 'transcoding'
          this.#scheduleEmit()
          const temp = await this.#transcodeFor(file, job, controller)
          sourcePath = temp.path
          sourceSize = temp.size
          job.phase = 'encrypting'
          this.#scheduleEmit()
        }

        const thumbnail = job.thumbnails
          ? await makeThumbnail(sourcePath, {
              // A cover is a per-file choice, so it only rides along when the
              // job holds exactly one file. A folder job samples as usual.
              coverPath: job.plan.files.length === 1 ? job.coverPath : null,
            })
          : null

        await encryptFile({
          src: sourcePath,
          dst: file.dst,
          password: job.password,
          thumbnail,
          signal: controller.signal,
          onProgress: (processed) => {
            job.doneBytes = job.baseBytes + processed
            this.#scheduleEmit()
          },
        })

        // The temporary transcode is ours to clean up, on every path out.
        if (sourcePath !== file.src) {
          await fsp.rm(sourcePath, { force: true }).catch(() => {})
        }

        job.baseBytes += sourceSize
        job.doneBytes = job.baseBytes
        job.doneFiles += 1
        job.phase = ''
        this.#scheduleEmit()
      }

      job.status = 'done'
      job.currentFile = ''
    } catch (err) {
      job.status = controller.signal.aborted ? 'cancelled' : 'failed'
      job.error = err.message
    } finally {
      this.controllers.delete(job.id)
      // The password has served its purpose; do not keep it in memory longer
      // than the job needs it.
      job.password = ''
      job.nameKey = null
      job.coverPath = null
      job.plan = null
      job.finishedAt = Date.now()
      this.#scheduleEmit()
    }
  }

  cancel(id) {
    const job = this.jobs.get(id)
    if (!job) return false

    if (job.status === 'scanning' || job.status === 'queued') {
      job.status = 'cancelled'
      job.finishedAt = Date.now()
      this.pending = this.pending.filter((item) => item.id !== id)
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
    for (const [id, job] of this.jobs) {
      if (['done', 'failed', 'cancelled'].includes(job.status)) {
        this.jobs.delete(id)
      }
    }
    this.#scheduleEmit()
    return this.snapshot()
  }

  cancelAll() {
    for (const id of this.jobs.keys()) this.cancel(id)
  }
}
