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
 * Answer a job parked in `blocked` by the stream check.
 *
 * `action`: `'encrypt'` (as it is), `'transcode'` (re-encode first), or
 * `'cancel'`. The snapshot is replaced from the reply so the row moves
 * immediately instead of waiting for the next push.
 */
export async function chooseStreamAction(id, action) {
  const res = await window.ske.jobs.chooseStream({ id, action })
  if (!res?.ok) throw new Error(res?.error || t('errors.chooseStreamFailed'))
  if (res.jobs) jobs.items = res.jobs
  return res.jobs
}

export async function clearFinished() {
  const res = await window.ske.jobs.clear()
  if (res?.ok) jobs.items = res.jobs
}

export function percent(job) {
  if (job.status === 'done') return 100
  if (!job.totalBytes) return 0
  return Math.min(100, Math.round((job.doneBytes / job.totalBytes) * 100))
}

export function activeCount(items = jobs.items) {
  // `blocked` counts as active: it is waiting on the user, not finished.
  return items.filter((job) => ['scanning', 'blocked', 'queued', 'running'].includes(job.status)).length
}
