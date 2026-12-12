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
import { deriveNameKey, encryptName } from './ske-names.js'
import { mimeFor } from './media-router.js'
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

/**
 * Whether this source can carry a cover.
 *
 * Video only: a cover exists to replace a frame sampled from a video. A still
 * image is already its own preview and a document has none, so listing either
 * would offer a choice that means nothing. Delegates to the streamability
 * module so there is one extension list rather than two that can drift apart.
 */
const isCoverable = isVideoFile

/**
 * Build the output plan for one source (file or folder).
 *
 * `onProgress` reports what has been found as the tree is walked. It is a
 * running total, not a fraction: a real denominator would need a separate
 * counting pass over the whole tree, and paying for that just to animate a bar
 * is a bad trade. The row shows a sweep plus these counters instead.
 */
async function buildPlan(srcPath, destDir, nameKey, onProgress = null) {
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
  let foundBytes = 0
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
        foundBytes += info.size
        // Throttled by the caller's emitter, so reporting every file is cheap.
        if (onProgress) onProgress({ files: files.length, bytes: foundBytes })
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
    this.lastEmitAt = 0
  }

  #scheduleEmit() {
    if (this.emitTimer) return
    // Leading edge: the first change after a quiet spell goes out immediately,
    // so a scan shows movement on its very first directory instead of waiting
    // out the throttle window. Trailing edge: bursts are still coalesced.
    if (this.lastEmitAt && Date.now() - this.lastEmitAt >= EMIT_INTERVAL_MS) {
      this.lastEmitAt = Date.now()
      this.onUpdate?.(this.snapshot())
      return
    }
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null
      this.lastEmitAt = Date.now()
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
      /** Discovery totals while scanning, so the row can show real movement. */
      scanFiles: job.scanFiles,
      scanBytes: job.scanBytes,
      /** Stream probes finished, out of how many videos need one. */
      probeDone: job.probeDone,
      probeTotal: job.probeTotal,
      currentFile: job.currentFile,
      error: job.error,
      destDir: job.destDir,
      /** Whether this job carries a user-chosen cover, for the queue row. */
      hasCover: job.hasCover,
      /**
       * Sources that will not stream, one entry per file. Reported by the scan
       * so the row can say what is wrong; the job then waits in `ready` (or
       * `blocked` when there is something to answer) until the user presses
       * encrypt.
       */
      streamIssues: (job.streamIssues || []).map((issue) => ({
        path: issue.path,
        name: path.basename(issue.path),
        reason: issue.reason,
        severity: issue.severity,
        container: issue.container,
        videoCodec: issue.videoCodec,
        audioCodec: issue.audioCodec,
        gopSec: issue.gopSec || 0,
        fragmented: !!issue.fragmented,
      })),
      /**
       * What the user chose for each flagged file, keyed by path.
       *
       * Per file, not per job: a folder of ten episodes can have two broken
       * ones, and re-encoding the eight good ones would be minutes of pointless
       * work and a generation of quality lost for nothing.
       *
       * `Object.fromEntries` rather than a spread — spreading a Map gives `{}`,
       * which silently looked like "nothing chosen".
       */
      streamActions: Object.fromEntries(job.streamActions || []),
      /** How many flagged files the user asked to re-encode. */
      transcodeCount: job.streamIssues
        ? job.streamIssues.filter((issue) => job.streamActions?.get(issue.path) === 'transcode').length
        : 0,
      /** `transcoding` while the re-encode runs, so the row can say why. */
      phase: job.phase,
      /** The row's own cover, so each queued source can be given a different one. */
      coverPath: job.coverPath || '',
      /**
       * Whether this row offers a cover at all.
       *
       * Video only, and only before the run starts. A cover replaces a frame
       * sampled from a video; an image is already its own preview, and an
       * archive or subtitle has no preview to replace, so offering the choice
       * there would be a button that does nothing.
       */
      coverable: !!job.plan
        && job.plan.files.length === 1
        && isCoverable(job.plan.files[0].src),
      /**
       * Files inside a folder job that can carry a cover, so the renderer can
       * offer one image per file. Empty for a single-file job, which uses
       * `coverPath` instead.
       */
      coverables: job.plan && job.plan.files.length > 1
        ? job.plan.files
            .filter((file) => isCoverable(file.src))
            .map((file) => ({
              src: file.src,
              name: path.relative(job.srcPath, file.src),
              hasCover: job.fileCovers.has(file.src),
            }))
        : [],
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
  add({ srcPath, destDir = '', password = '', nameKey, thumbnails = true, coverPath = null, streamCheck = true }) {
    // A row may be staged before the folder and password are typed: choosing
    // sources must never be blocked by an empty form. `start` checks both and
    // rebuilds the plan once they arrive.
    if (!srcPath) throw new Error(t('errors.srcOrDestMissing'))

    const job = {
      id: crypto.randomBytes(6).toString('hex'),
      kind: 'file',
      name: path.basename(srcPath) || srcPath,
      srcPath,
      destDir,
      password,
      // Placeholder key so the scan can name the planned outputs; `start`
      // re-derives it from the real password and plans again.
      nameKey: nameKey || deriveNameKey(password || ''),
      thumbnails,
      coverPath,
      /**
       * Per-file covers for a folder job, keyed by absolute source path.
       *
       * A folder holds unrelated files, so one image for the batch would be
       * wrong; each file keeps its own choice and falls back to the automatic
       * sample when it has none.
       */
      fileCovers: new Map(),
      /**
       * Whether to probe the source for streamability while scanning.
       *
       * Done here rather than in a dialog because the answer is not a decision:
       * encryption works on any bytes, so nothing is blocked either way. The
       * queue row simply says what will not play, which is where the user is
       * already looking.
       */
      streamCheck,
      /** Populated by `#scan`: one entry per source that will not stream. */
      streamIssues: [],
      /** Per-file answers: path → `'encrypt'` or `'transcode'`. */
      streamActions: new Map(),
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
      /** Discovery totals while the scan walks the tree. */
      scanFiles: 0,
      scanBytes: 0,
      /** Stream probes finished, out of how many videos need one. */
      probeDone: 0,
      probeTotal: 0,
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
      // A re-scan (the folder or password arrived after staging) must not stack
      // its findings on top of the previous run's.
      job.streamIssues = []
      job.probeDone = 0
      job.probeTotal = 0
      job.currentFile = ''
      job.scanFiles = 0
      job.scanBytes = 0

      // Publish discovery progress while the tree is walked. The first pass
      // counts directories so this bar has a denominator from the first frame.
      const plan = await buildPlan(job.srcPath, job.destDir, job.nameKey, ({ files, bytes }) => {
        job.scanFiles = files
        job.scanBytes = bytes
        this.#scheduleEmit()
      })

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

      // Probe every video while still `scanning`, so the row can report what is
      // wrong before the user commits. A folder gets every file checked: the
      // answer is per source, and the row lists whichever ones fail.
      if (job.streamCheck) {
        const videos = plan.files.filter((file) => isVideoFile(file.src))
        for (const [index, file] of videos.entries()) {
          if (job.status === 'cancelled') return
          // The probe has its own denominator, so the row can say "3/9" rather
          // than a bar that sits still for the whole batch.
          job.probeDone = index
          job.probeTotal = videos.length
          job.currentFile = videos.length > 1
            ? t('encrypt.probingOf', { done: index + 1, total: videos.length, name: path.basename(file.src) })
            : ''
          this.#scheduleEmit()
          const verdict = await this.#probeStream(file.src)
          if (verdict) job.streamIssues.push({ ...verdict, path: file.src })
        }
        job.probeDone = videos.length
        job.probeTotal = videos.length
        job.currentFile = ''
        if (job.status === 'cancelled') return
      }

      // Ready to run, but waiting for the user to press encrypt. Nothing starts
      // on its own: the queue is a staging area, and a re-encode decision should
      // not be made by a timer.
      job.status = job.streamIssues.length ? 'blocked' : 'ready'
      this.#scheduleEmit()
    } catch (err) {
      if (job.status === 'cancelled') return
      job.status = 'failed'
      job.error = err.message
      job.finishedAt = Date.now()
      this.#scheduleEmit()
    }
  }

  /**
   * Probe one source and return its verdict when it will not stream, else null.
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
   * Record what to do about the sources that will not stream.
   *
   * `action`:
   *   `'encrypt'` — encrypt the sources as they are. The container is valid and
   *                 plays in anything with the right codecs; only the browser
   *                 stream path is affected, and the user may not care.
   *   `'transcode'` — re-encode those sources to a streamable MP4 first, then
   *                 encrypt that. Slow, but the result plays everywhere.
   *
   * Only records the choice: the job still waits for `start`, because pressing
   * "transcode" is not the same as pressing "encrypt now".
   */
  setStreamAction(id, action, filePath = null) {
    const job = this.jobs.get(id)
    if (!job) throw new Error(t('errors.jobMissing'))
    if (!job.streamActions) job.streamActions = new Map()

    const value = action === 'transcode' ? 'transcode' : 'encrypt'
    // With a path the answer covers that file; without one, every flagged file,
    // which is what a single-file row and the bulk buttons want.
    const targets = filePath ? [filePath] : (job.streamIssues || []).map((i) => i.path)
    for (const target of targets) job.streamActions.set(target, value)

    this.#scheduleEmit()
    return this.snapshot()
  }

  /**
   * Give one queued source its own cover image, or clear it.
   *
   * Per job rather than per batch: the queue is a staging area, and picking a
   * cover for one file should not stamp the rest.
   *
   * `filePath` addresses one file inside a folder job. Without it the cover
   * applies to the whole single-file job, which is the only shape where one
   * image speaks for everything being encrypted.
   */
  setCover(id, coverPath, filePath = null) {
    const job = this.jobs.get(id)
    if (!job) throw new Error(t('errors.jobMissing'))
    if (!['scanning', 'ready', 'blocked'].includes(job.status)) {
      throw new Error(t('errors.jobAlreadyStarted'))
    }

    if (filePath) {
      if (!job.plan) throw new Error(t('errors.jobNotScanned'))
      const known = job.plan.files.some((file) => file.src === filePath)
      if (!known) throw new Error(t('errors.coverFileUnknown'))
      if (coverPath && !isCoverable(filePath)) throw new Error(t('errors.coverVideoOnly'))
      if (coverPath) job.fileCovers.set(filePath, coverPath)
      else job.fileCovers.delete(filePath)
      this.#scheduleEmit()
      return this.snapshot()
    }

    // A single-file job: the cover only means anything when the source is video.
    if (coverPath) {
      const only = job.plan?.files?.[0]
      if (!only || !isCoverable(only.src)) throw new Error(t('errors.coverVideoOnly'))
    }

    job.coverPath = coverPath || null
    job.hasCover = !!job.coverPath && (!job.plan || job.plan.files.length === 1)
    this.#scheduleEmit()
    return this.snapshot()
  }

  /**
   * Start a job that is waiting in `ready` or `blocked`.
   *
   * A job with stream issues starts even when the user never picked an action:
   * the default is to encrypt as-is, which is what the source already is. That
   * keeps "press encrypt" a single decision instead of a hidden prerequisite.
   */
  /**
   * Start a job that is waiting in `ready` or `blocked`.
   *
   * The form values arrive here as well as at `add`: a row can be staged before
   * the folder and password are filled, so the ones typed later are the truth.
   * A changed folder or password invalidates the planned paths, and the plan is
   * rebuilt before the job joins the queue.
   */
  async start(id, { destDir, password } = {}) {
    const job = this.jobs.get(id)
    if (!job) throw new Error(t('errors.jobMissing'))
    if (!['ready', 'blocked'].includes(job.status)) {
      throw new Error(t('errors.jobNotWaiting'))
    }

    let stale = false
    if (destDir && destDir !== job.destDir) {
      job.destDir = destDir
      stale = true
    }
    if (password && password !== job.password) {
      job.password = password
      job.nameKey = deriveNameKey(password)
      stale = true
    }
    if (!job.destDir) throw new Error(t('errors.needOutputDir'))
    if (!job.password) throw new Error(t('errors.noPassword'))

    // Re-plan only when the answers changed, or when the first scan could not
    // run at all (a row staged without a folder).
    if (stale || !job.plan) {
      job.status = 'scanning'
      this.#scheduleEmit()
      await this.#scan(job)
      if (!['ready', 'blocked'].includes(job.status)) return this.snapshot()
    }

    if (!job.streamActions) job.streamActions = new Map()
    // Anything the user never answered for is encrypted as-is: the source is
    // already what it is, and doing nothing is always a valid answer.
    for (const issue of job.streamIssues || []) {
      if (!job.streamActions.has(issue.path)) job.streamActions.set(issue.path, 'encrypt')
    }
    job.status = 'queued'
    this.pending.push(job)
    this.#scheduleEmit()
    this.#pump()
    return this.snapshot()
  }

  /** Start everything that is staged. Returns how many were started. */
  async startAll({ destDir, password } = {}) {
    let started = 0
    for (const job of [...this.jobs.values()]) {
      if (job.status !== 'ready' && job.status !== 'blocked') continue
      try {
        await this.start(job.id, { destDir, password })
        started += 1
      } catch {
        // A row still missing its folder or password stays staged; the rest run.
      }
    }
    return { started, jobs: this.snapshot() }
  }

  /**
   * Re-encode one file to a streamable MP4 and return the temporary path.
   *
   * The output goes beside the source (same volume, so no cross-device copy) in
   * a dotted name the cleanup pass can spot. The caller deletes it; this method
   * only reports where it wrote.
   */
  async #transcodeFor(file, job, issue, controller) {
    const { transcodeToStreamable } = await import('./transcode.js')
    const dir = path.dirname(file.src)
    const base = path.basename(file.src, path.extname(file.src))
    const temp = path.join(dir, `.ske-transcode-${job.id}-${base}.mp4`)

    await transcodeToStreamable({
      src: file.src,
      dst: temp,
      verdict: issue,
      durationSec: issue?.durationSec || 0,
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
        // the container is built from that instead. Only files the user marked
        // are re-encoded — a folder of mixed sources keeps the good ones
        // byte-identical.
        let sourcePath = file.src
        let sourceSize = file.size
        const wantsTranscode = job.streamActions?.get(file.src) === 'transcode'
        const issue = wantsTranscode
          ? job.streamIssues.find((entry) => entry.path === file.src)
          : null
        if (issue) {
          job.phase = 'transcoding'
          this.#scheduleEmit()
          const temp = await this.#transcodeFor(file, job, issue, controller)
          sourcePath = temp.path
          sourceSize = temp.size
          job.phase = 'encrypting'
          this.#scheduleEmit()
        }

        // A per-file cover wins; otherwise a single-file job uses the row's own
        // cover, and a folder falls back to sampling this file.
        const coverForFile = job.fileCovers.get(file.src)
          || (job.plan.files.length === 1 ? job.coverPath : null)

        const thumbnail = job.thumbnails
          ? await makeThumbnail(sourcePath, { coverPath: coverForFile })
          : null

        // The container must name the user's file, not the temporary re-encode:
        // the temp is `.ske-transcode-<job>-<base>.mp4`, and storing that would
        // make every transcoded container look like a crash dump. The MIME
        // follows the bytes actually written, so the original extension can stay
        // while the container remains playable.
        const transcoded = sourcePath !== file.src
        const plainName = path.basename(file.src)
        await encryptFile({
          src: sourcePath,
          dst: file.dst,
          password: job.password,
          thumbnail,
          meta: {
            name: plainName,
            mime: transcoded ? 'video/mp4' : mimeFor(plainName),
            size: sourceSize,
          },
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
      job.fileCovers.clear()
      job.plan = null
      job.finishedAt = Date.now()
      this.#scheduleEmit()
    }
  }

  cancel(id) {
    const job = this.jobs.get(id)
    if (!job) return false

    // `ready` and `blocked` are staged rows: nothing is running yet, so there is
    // no controller to abort.
    if (['scanning', 'ready', 'blocked', 'queued'].includes(job.status)) {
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