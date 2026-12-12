/**
 * Encryption queue state.
 *
 * Progress is pushed from the main process rather than polled, so a long encode
 * costs one message per ~150 ms instead of an IPC round-trip per tick.
 */
import { reactive } from 'vue'
import { t } from '../i18n.js'

export const jobs = reactive({
  items: [],
  loaded: false,
})

let unsubscribe = null

export function subscribeJobs() {
  if (unsubscribe) return unsubscribe
  if (!window.ske?.jobs) return null

  unsubscribe = window.ske.jobs.onUpdate((items) => {
    jobs.items = items
    jobs.loaded = true
  })

  window.ske.jobs.list().then((res) => {
    if (res?.ok) {
      jobs.items = res.jobs
      jobs.loaded = true
    }
  })

  return unsubscribe
}

export function unsubscribeJobs() {
  unsubscribe?.()
  unsubscribe = null
}

export async function addJob({ srcPath, destDir, password, coverPath = null }) {
  const res = await window.ske.jobs.add({ srcPath, destDir, password, coverPath })
  if (!res?.ok) throw new Error(res?.error || t('errors.enqueueJobFailed'))
  return res.job
}

export async function cancelJob(id) {
  const res = await window.ske.jobs.cancel(id)
  if (!res?.ok) throw new Error(res?.error || t('errors.cancelJobFailed'))
}

/**
 * Record how to handle a row whose sources will not stream.
 *
 * `action`: `'encrypt'` (as-is) or `'transcode'` (re-encode first). This only
 * records the choice; the row still waits for `startJob`.
 */
/**
 * Record what to do about a source that will not stream. Does not start anything.
 *
 * `filePath` answers for one file inside a folder job; omit it to answer for
 * every flagged file at once, which is what a single-file row wants.
 */
export async function setStreamAction(id, action, filePath = null) {
  const res = await window.ske.jobs.setStreamAction({ id, action, filePath })
  if (!res?.ok) throw new Error(res?.error || t('errors.chooseStreamFailed'))
  if (res.jobs) jobs.items = res.jobs
  return res.jobs
}

/**
 * Give one staged row its own cover, or clear it with `null`.
 *
 * `filePath` targets one file inside a folder job; omit it for a single-file
 * job, where one image speaks for the whole thing.
 */
export async function setJobCover(id, coverPath, filePath = null) {
  const res = await window.ske.jobs.setCover({ id, coverPath, filePath })
  if (!res?.ok) throw new Error(res?.error || t('errors.setCoverFailed'))
  if (res.jobs) jobs.items = res.jobs
  return res.jobs
}

/** Start one staged row, handing over the folder and password filled in since. */
export async function startJob(id, { destDir = '', password = '' } = {}) {
  const res = await window.ske.jobs.start(id, { destDir, password })
  if (!res?.ok) throw new Error(res?.error || t('errors.startJobFailed'))
  if (res.jobs) jobs.items = res.jobs
  return res.jobs
}

/** Start every staged row. Returns how many were started. */
export async function startAllJobs({ destDir = '', password = '' } = {}) {
  const res = await window.ske.jobs.startAll({ destDir, password })
  if (!res?.ok) throw new Error(res?.error || t('errors.startJobFailed'))
  if (res.jobs) jobs.items = res.jobs
  return res.started || 0
}

export async function clearFinished() {
  const res = await window.ske.jobs.clear()
  if (res?.ok) jobs.items = res.jobs
}

/**
 * A job's completion, from encrypted bytes.
 *
 * Only meaningful once the run starts: the scan has no denominator, so its row
 * uses a sweep instead of a percentage rather than inventing one.
 */
export function percent(job) {
  if (job.status === 'done') return 100
  if (!job.totalBytes) return 0
  return Math.min(100, Math.round((job.doneBytes / job.totalBytes) * 100))
}

export function activeCount(items = jobs.items) {
  // `ready` and `blocked` count as active: they are staged and waiting on the
  // user, not finished.
  return items.filter((job) =>
    ['scanning', 'ready', 'blocked', 'queued', 'running'].includes(job.status),
  ).length
}

/** Rows the user can still start: scanned, or waiting on a stream decision. */
export function stagedCount(items = jobs.items) {
  return items.filter((job) => ['ready', 'blocked'].includes(job.status)).length
}
