<!--
  Confirmation for an upload batch.

  Two things are worth stating before files leave the machine: where they are
  going, and whether they stay encrypted on the way. The web client offers the
  same switch; here it defaults to on, because the folder being browsed is
  normally the encrypted tree.
-->
<template>
  <AppDialog
    :visible="visible"
    :title="$t('browse.uploadTitle')"
    :description="$t('browse.uploadTo', { folder })"
    :width="460"
    :busy="busy"
    :error="error"
    @cancel="cancel"
    @submit="submit"
  >
    <label class="dlg-check">
      <input v-model="encrypt" type="checkbox" />
      <span>{{ $t('browse.uploadEncrypt') }}</span>
    </label>

    <p class="hint">
      {{ encrypt ? $t('browse.uploadEncryptHint') : $t('browse.uploadPlainHint') }}
    </p>

    <!-- Streaming check. Only appears when the probe found something: a batch of
         files that all play fine should not grow a section nobody needs. -->
    <section v-if="checking" class="stream checking">
      <span class="spinner" aria-hidden="true"></span>
      <span>
        {{
          progress.total
            ? $t('browse.streamCheckingProgress', progress)
            : $t('browse.streamChecking')
        }}
      </span>
      <button class="link skip" type="button" @click="skipCheck">
        {{ $t('browse.streamSkipCheck') }}
      </button>
    </section>

    <section v-else-if="blocked.length" class="stream warn">
      <h4>{{ $t('browse.streamTitle', { count: blocked.length }) }}</h4>
      <p class="hint">{{ streamSummary }}</p>

      <div class="blocked">
        <div v-for="item in shownBlocked" :key="item.path" class="blocked-item">
          <span class="name" :title="item.name">{{ item.name }}</span>
          <span class="reason" :class="{ degraded: item.severity === 'degraded' }">
            {{ reasonLabel(item) }}
          </span>
        </div>
      </div>
      <p v-if="hiddenBlocked" class="hint">
        {{ $t('browse.uploadMoreBlocked', { count: hiddenBlocked }) }}
      </p>

      <label v-if="fixableCount" class="dlg-check">
        <input v-model="transcode" type="checkbox" />
        <span>{{ $t('browse.streamTranscode') }}</span>
      </label>
      <p v-if="fixableCount && transcode" class="hint">
        {{ $t('browse.streamTranscodeHint', { count: fixableCount }) }}
      </p>
      <p v-else-if="fixableCount" class="hint">
        {{ $t('browse.streamTranscodeOff') }}
      </p>

      <p v-if="unfixableCount" class="hint danger">
        {{ $t('browse.streamUnfixable', { count: unfixableCount }) }}
      </p>
    </section>

    <div class="files">
      <div v-for="file in shownFiles" :key="file.path" class="file">
        <div class="file-row">
          <span class="name" :title="fileLabel(file)">{{ fileLabel(file) }}</span>
          <span class="size mono">{{ formatSize(file.size) }}</span>
        </div>
        <!-- Only videos: a still image is its own preview, and a cover would
             just replace one picture with another. Hidden while encryption is
             off, because a plain upload writes no container to carry it. -->
        <div v-if="encrypt && videos.includes(file.path)" class="file-cover">
          <span class="cover-state" :class="{ chosen: covers[file.path] }">
            {{ covers[file.path] ? $t('encrypt.coverBadge') : $t('encrypt.coverAuto') }}
          </span>
          <button class="link" type="button" @click="pickCover(file)">
            {{ covers[file.path] ? $t('encrypt.coverChange') : $t('encrypt.coverChoose') }}
          </button>
          <button v-if="covers[file.path]" class="link" type="button" @click="clearCover(file)">
            {{ $t('encrypt.coverClear') }}
          </button>
        </div>
      </div>
    </div>
    <p v-if="hiddenFiles" class="hint">
      {{ $t('browse.uploadMoreFiles', { count: hiddenFiles }) }}
    </p>

    <template #footer>
      <button class="ghost" type="button" :disabled="busy" @click="cancel">
        {{ $t('common.cancel') }}
      </button>
      <button class="primary" type="submit" :disabled="busy || !files.length || checking">
        {{ busy ? $t('browse.uploadAdding') : $t('browse.uploadCount', { count: files.length }) }}
      </button>
    </template>
  </AppDialog>
</template>

<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import AppDialog from './AppDialog.vue'
import { formatSize } from '../state/cloud.js'
import { cancelUploadInspect, onUploadInspectProgress } from '../state/uploads.js'
import { t } from '../i18n.js'

/** A folder can hold thousands of files; the dialog lists a readable slice. */
const MAX_LISTED_FILES = 200
const MAX_LISTED_BLOCKED = 100

const props = defineProps({
  visible: { type: Boolean, default: false },
  /** Plain-text folder name, for the description line only. */
  folder: { type: String, default: '/' },
  files: { type: Array, default: () => [] },
  busy: { type: Boolean, default: false },
  error: { type: String, default: '' },
})

const emit = defineEmits(['cancel', 'submit'])

const encrypt = ref(true)
const transcode = ref(false)
const checking = ref(false)
const blocked = ref([])
/** Videos in this batch: only they can carry a cover. */
const videos = ref([])
/** Source path → chosen cover image, for the videos the user picked one for. */
const covers = ref({})
/** Probe progress; `total` stays 0 until the first file finishes. */
const progress = ref({ done: 0, total: 0 })
/** Verdicts the probe already produced, so the queue does not probe again. */
const verdicts = ref({})
/** Request id of the running probe, so its progress events are recognised. */
const inspectId = ref('')
/** Set when the user chose to skip the check: its result must not come back. */
const skippedCheck = ref(false)
let stopProgress = null

const shownFiles = computed(() => props.files.slice(0, MAX_LISTED_FILES))
const hiddenFiles = computed(() => Math.max(0, props.files.length - shownFiles.value.length))
const shownBlocked = computed(() => blocked.value.slice(0, MAX_LISTED_BLOCKED))
const hiddenBlocked = computed(() => Math.max(0, blocked.value.length - shownBlocked.value.length))

/** What the row says: a folder upload keeps its relative directory visible. */
function fileLabel(file) {
  return file.dir ? `${file.dir}/${file.name}` : file.name
}

/**
 * A batch made only of `.ske` files is already a container: encrypting it
 * again would produce `.ske.ske` and hide the original tree from the library.
 * Such a batch therefore opens with the switch off; one plain file is enough
 * to keep the safe default on.
 */
const allEncrypted = computed(
  () =>
    props.files.length > 0 &&
    props.files.every((file) => /\.ske$/i.test(file.name || file.path || '')),
)

const fixableCount = computed(() => blocked.value.filter((item) => item.fixable).length)
const unfixableCount = computed(() => blocked.value.filter((item) => !item.fixable).length)

/**
 * One sentence for the whole batch.
 *
 * The two severities mean different things to the user — "will not play" and
 * "plays but seeking is slow" — so the summary says which mix they are looking
 * at rather than averaging the two into "cannot stream".
 */
const streamSummary = computed(() => {
  const fatal = blocked.value.filter((item) => item.severity === 'fatal').length
  const degraded = blocked.value.filter((item) => item.severity === 'degraded').length
  if (fatal && degraded) {
    return t('browse.streamSummaryMixed', { fatal, degraded })
  }
  if (degraded) return t('browse.streamSummaryDegraded', { count: degraded })
  return t('browse.streamSummaryFatal', { count: fatal })
})

function reasonLabel(item) {
  // Explicit branches rather than a lookup table: the audit script only sees
  // literal translate calls, and a key hidden behind a variable is a key nobody
  // can check for staleness later.
  const container = (item.container || '').toUpperCase()
  switch (item.reason) {
    case 'container':
      return t('browse.streamReasonContainer', { container })
    case 'video-codec':
      return t('browse.streamReasonVideo', { video: item.videoCodec || '—' })
    case 'audio-codec':
      return t('browse.streamReasonAudio', { audio: item.audioCodec || '—' })
    case 'keyframes':
      return t('browse.streamReasonKeyframes', { gop: (item.gopSec || 0).toFixed(0) })
    case 'fragmented':
      return t('browse.streamReasonFragmented')
    case 'faststart':
      return t('browse.streamReasonFaststart')
    case 'unreadable':
      return t('browse.streamReasonUnreadable')
    case 'no-video':
      return t('browse.streamReasonNoVideo')
    default:
      return t('browse.streamReasonOther')
  }
}

/**
 * Probe the batch whenever the dialog opens.
 *
 * The probe is a subprocess per video and a dropped folder can carry many, so
 * it reports progress and stays cancellable. `files` changing while the dialog
 * is up is a new batch and therefore worth re-checking.
 */
async function runCheck() {
  if (!props.visible || !props.files.length) return
  if (!window.ske?.uploads?.inspect) return

  // A second batch must not leave the previous probe running behind it.
  cancelUploadInspect(inspectId.value)

  const id = `upload-check-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  inspectId.value = id
  progress.value = { done: 0, total: 0 }
  skippedCheck.value = false
  verdicts.value = {}
  checking.value = true
  blocked.value = []
  videos.value = []
  transcode.value = false

  stopProgress?.()
  stopProgress = onUploadInspectProgress((entry) => {
    if (entry?.id !== id) return
    progress.value = { done: Number(entry.done) || 0, total: Number(entry.total) || 0 }
  })

  try {
    const res = await window.ske.uploads.inspect({ files: props.files.map((f) => f.path), id })
    // A newer batch has taken over the dialog while this one was running: its
    // answer describes files that are no longer in the batch.
    if (inspectId.value !== id) return
    // The video list is what offers a cover per file, so it is kept even when
    // the user skipped the check: only the verdicts are thrown away.
    if (res?.ok && Array.isArray(res.videos)) videos.value = res.videos
    if (!skippedCheck.value && res?.ok && Array.isArray(res.blocked)) {
      blocked.value = res.blocked
      // Hand the measurements back to the queue: probing is a subprocess per
      // file, and nothing would have changed since the dialog opened.
      if (res.verdicts && typeof res.verdicts === 'object') verdicts.value = res.verdicts
      // Default the box on only for files that will not play at all. A file
      // that merely seeks slowly still plays, so re-encoding it should be the
      // user's explicit choice, not something they have to notice and undo.
      transcode.value = res.blocked.some(
        (item) => item.fixable && item.severity === 'fatal',
      )
    }
  } catch {
    // A failed probe must not block the upload; the files simply go as they are.
  } finally {
    // `stopProgress` and `checking` belong to the *current* run: a cancelled
    // one finishing late must not stop the listener or the spinner of its
    // replacement.
    if (inspectId.value !== id) return
    inspectId.value = ''
    stopProgress?.()
    stopProgress = null
    checking.value = false
  }
}

/** Stop waiting for the probe; the batch uploads with no verdict attached. */
function skipCheck() {
  if (!checking.value) return
  skippedCheck.value = true
  checking.value = false
  blocked.value = []
  verdicts.value = {}
  transcode.value = false
  cancelUploadInspect(inspectId.value)
}

/** Start the probe once per flush: opening a batch sets both `visible` and `files`. */
let checkQueued = false
function scheduleCheck() {
  if (checkQueued) return
  checkQueued = true
  queueMicrotask(() => {
    checkQueued = false
    runCheck()
  })
}

// Each batch starts from the safe choice, even if the last one was turned off.
watch(
  () => props.visible,
  (visible) => {
    if (visible) {
      encrypt.value = !allEncrypted.value
      covers.value = {}
      scheduleCheck()
      return
    }
    // Closing the dialog must not leave a folder-wide probe running behind it.
    cancelUploadInspect(inspectId.value)
    stopProgress?.()
    stopProgress = null
  },
)

watch(
  () => props.files,
  () => {
    // A new batch replaces the old one: a cover picked for a file that is no
    // longer in it would be rejected by the queue as unknown.
    covers.value = {}
    if (props.visible) scheduleCheck()
  },
)

/** Pick one video's cover; the batch itself is untouched. */
async function pickCover(file) {
  const res = await window.ske.dialog.pickCover()
  if (!res?.ok || !res.path) return
  covers.value = { ...covers.value, [file.path]: res.path }
}

function clearCover(file) {
  const next = { ...covers.value }
  delete next[file.path]
  covers.value = next
}

function cancel() {
  if (props.busy) return
  emit('cancel')
}

function submit() {
  if (props.busy || !props.files.length || checking.value) return
  emit('submit', {
    encrypt: encrypt.value,
    // `null` means the question never came up: the queue then uploads as-is but
    // still probes. A skipped check says `'off'` outright, so the queue does not
    // start the same per-file probes the user just declined.
    transcode: skippedCheck.value
      ? 'off'
      : blocked.value.length
        ? (transcode.value ? 'auto' : 'off')
        : null,
    // Measurements already taken, so the queue does not spawn ffprobe again.
    verdicts: skippedCheck.value ? {} : { ...verdicts.value },
    // Only when encrypting: a plain upload writes no container to put it in.
    covers: encrypt.value ? { ...covers.value } : null,
  })
}

// The dialog can be torn down while a probe is still running (closing the
// window, navigating away); neither the listener nor the probe should outlive it.
onBeforeUnmount(() => {
  stopProgress?.()
  stopProgress = null
  cancelUploadInspect(inspectId.value)
})
</script>

<style scoped>
.hint {
  margin: 0;
  font-size: 12px;
  color: var(--muted);
}

.hint.danger {
  color: var(--danger);
}

/* The streaming verdict: a bordered block so it reads as a finding, not as
   another paragraph of the dialog's own prose. */
.stream {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--line-soft);
  border-radius: var(--radius-sm);
  font-size: 12px;
}

.stream h4 {
  margin: 0;
  font-size: 12.5px;
  font-weight: 600;
}

.stream.warn {
  border-color: color-mix(in srgb, var(--warning, #d97706) 45%, var(--line-soft));
  background: color-mix(in srgb, var(--warning, #d97706) 8%, transparent);
}

.stream.checking {
  flex-direction: row;
  align-items: center;
  color: var(--muted);
}

.stream.checking .skip {
  margin-left: auto;
  flex: 0 0 auto;
}

.spinner {
  width: 12px;
  height: 12px;
  border: 2px solid var(--line-soft);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.blocked {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 120px;
  overflow-y: auto;
}

.blocked-item {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
}

.blocked-item .name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.blocked-item .reason {
  flex: 0 0 auto;
  font-size: 11px;
  color: var(--muted);
}

/* A degraded file still plays, so its reason must not read like a failure. */
.blocked-item .reason.degraded {
  color: var(--muted);
  font-style: italic;
}

.files {
  max-height: 220px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px;
  border: 1px solid var(--line-soft);
  border-radius: var(--radius-sm);
}

.file {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 4px 6px;
  font-size: 12px;
}

.file-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

/* One line per video: the current state on the left, the actions on the right.
   Kept inside the file row rather than in its own list, so a batch of videos
   still reads as one list instead of growing a second one beside it. */
.file-cover {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-left: 1px;
  font-size: 11px;
  color: var(--muted);
}

.cover-state.chosen {
  color: var(--accent);
}

.link {
  padding: 0;
  border: 0;
  background: none;
  font: inherit;
  color: var(--accent);
  cursor: pointer;
}

.link:hover {
  text-decoration: underline;
}

.name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.size {
  flex: 0 0 auto;
  font-size: 11.5px;
  color: var(--muted);
}
</style>
