/**
 * Upload queue mirrors the main process, never owns it.
 *
 * Same contract as downloads: the main process pushes snapshots, the state
 * module subscribes once for the whole app, and views read it. Progress is
 * pushed rather than polled because the queue can be encrypting a 4 GiB video
 * while the user browses another folder.
 */
import { reactive } from 'vue'
import { t } from '../i18n.js'

export const uploads = reactive({
  items: [],
  loading: false,
})

let unsubscribe = null

export function subscribeUploads() {
  const bridge = window.ske?.uploads
  if (!bridge || unsubscribe) return
  unsubscribe = bridge.onUpdate((snapshot) => {
    uploads.items = snapshot
  })
}

export async function refreshUploads() {
  const bridge = window.ske?.uploads
  if (!bridge) return
  uploads.loading = true
  try {
    const res = await bridge.list()
    if (res?.ok) uploads.items = res.uploads
  } finally {
    uploads.loading = false
  }
}

/**
 * Turn paths dropped onto the window into upload candidates.
 *
 * A drop yields `File` objects with no size and no guarantee the file still
 * exists; the main process answers both. A dropped folder is expanded into one
 * entry per file, each carrying the relative `dir` it keeps on the server, and
 * the payload says how many entries were skipped or cut off.
 */
export async function prepareUploads(paths) {
  const res = await window.ske.uploads.prepare(paths)
  if (!res?.ok) throw new Error(res?.error || t('errors.readDroppedFailed'))
  return {
    files: res.files || [],
    skipped: res.skipped || 0,
    /** True when the drop held more than `limit` files and the walk stopped. */
    truncated: !!res.truncated,
    limit: Number(res.limit) || 0,
  }
}

/** Progress of a batch video probe, keyed by the dialog's request id. */
export function onUploadInspectProgress(handler) {
  return window.ske?.uploads?.onInspectProgress?.(handler) || (() => {})
}

/** Stop probing: the dialog was closed, or the user skipped the check. */
export function cancelUploadInspect(id) {
  if (!id) return
  window.ske?.uploads?.cancelInspect?.(id).catch?.(() => {})
}

/**
 * @param {{ sessionId: string, path: string, files: { path: string, name?: string }[], encrypt?: boolean }} input
 */
/**
 * Queue a batch.
 *
 * `transcode` is the answer to the streaming question: `'auto'` fixes the files
 * that cannot play, `'off'` uploads them untouched, `null` means the question
 * never came up (no video in the batch, or the check could not run).
 *
 * `verdicts` carries the probe results the dialog already showed, keyed by path,
 * so the queue does not spawn ffprobe a second time per file.
 *
 * `covers` maps a source path to the image the user picked for it. Each upload
 * row is a single file, so a batch can give every video its own cover.
 */
export async function enqueueUploads({
  sessionId,
  path,
  files,
  encrypt = true,
  transcode = null,
  verdicts = null,
  covers = null,
}) {
  // Reactive proxies cannot cross IPC: structured clone rejects a Vue proxy
  // with a bare "An object could not be cloned", which reads like a main
  // process bug. Rebuild the list as plain records first.
  const plainFiles = (files || []).map((file) => ({
    path: file.path,
    name: file.name,
    size: file.size,
    // A file from a dropped folder keeps its relative directory on the server.
    dir: file.dir || '',
  }))

  // Same reason as `files`: the dialog keeps probe results in reactive state,
  // so every verdict is a Vue proxy and would break the structured clone.
  // A JSON round-trip is enough — verdicts only hold strings, numbers and
  // booleans, and the main process treats missing fields as defaults.
  const plainVerdicts = verdicts ? JSON.parse(JSON.stringify(verdicts)) : null

  // Values are paths (strings), but the object itself still comes from reactive
  // state; rebuild it so no proxy reaches the structured clone.
  const plainCovers = covers && typeof covers === 'object'
    ? Object.fromEntries(
        Object.entries(covers)
          .filter(([, coverPath]) => typeof coverPath === 'string' && coverPath)
          .map(([srcPath, coverPath]) => [srcPath, coverPath]),
      )
    : null

  const res = await window.ske.uploads.add({
    sessionId,
    path,
    files: plainFiles,
    encrypt,
    transcode,
    verdicts: plainVerdicts,
    covers: plainCovers,
  })
  if (!res?.ok) throw new Error(res?.error || t('errors.enqueueUploadFailed'))
  if (res.uploads) uploads.items = res.uploads
  return res.jobs
}

export async function cancelUpload(id) {
  const res = await window.ske.uploads.cancel(id)
  if (!res?.ok) throw new Error(res?.error || t('errors.cancelFailed'))
  if (res.uploads) uploads.items = res.uploads
}

export async function clearUploads() {
  const res = await window.ske.uploads.clear()
  if (!res?.ok) throw new Error(res?.error || t('errors.cleanFailed'))
  if (res.uploads) uploads.items = res.uploads
}

/** Finished rows: drop the record only, or the cloud file with it too. */
export async function forgetUpload(id) {
  const res = await window.ske.uploads.forget(id)
  if (!res?.ok) throw new Error(res?.error || t('errors.cleanFailed'))
  if (res.uploads) uploads.items = res.uploads
}

export async function deleteUploadFile(id) {
  const res = await window.ske.uploads.deleteRemote(id)
  if (!res?.ok) throw new Error(res?.error || t('errors.deleteFileFailed'))
  if (res.uploads) uploads.items = res.uploads
}

/** Rows that still have work to do. */
export function activeUploads() {
  return uploads.items.filter((item) => item.status === 'queued' || item.status === 'running')
}
