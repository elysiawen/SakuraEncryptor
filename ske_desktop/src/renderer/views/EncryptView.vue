<template>
  <div class="page">
    <SegmentSwitch v-model="view" :options="viewOptions" />

    <div class="page-head">
      <div>
        <h2>{{ view === 'decrypt' ? $t('decrypt.title') : $t('encrypt.title') }}</h2>
        <p v-if="mode === 'files' && view === 'decrypt'">{{ $t('decrypt.subtitle') }}</p>
        <p v-else-if="mode === 'files'">{{ $t('encrypt.subtitleFiles') }}</p>
        <p v-else>{{ $t('encrypt.subtitleText') }}</p>
      </div>
      <div class="row">
        <div class="segmented" role="tablist">
          <button
            type="button"
            role="tab"
            :aria-selected="mode === 'files'"
            :class="{ on: mode === 'files' }"
            @click="mode = 'files'"
          >
            {{ $t('encrypt.tabFiles') }}
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="mode === 'text'"
            :class="{ on: mode === 'text' }"
            @click="mode = 'text'"
          >
            {{ $t('encrypt.tabText') }}
          </button>
        </div>
        <button
          v-if="view === 'encrypt' && mode === 'files' && finishedCount"
          class="ghost"
          type="button"
          @click="clear"
        >
          {{ $t('common.clearFinished') }}
        </button>
      </div>
    </div>

    <section v-if="view === 'encrypt' && mode === 'files'" class="card settings">
      <div class="field">
        <label>{{ $t('encrypt.outputDir') }}</label>
        <div class="row">
          <input
            class="grow"
            :value="outputDir"
            readonly
            :placeholder="$t('common.outputDirPlaceholder')"
          />
          <button class="ghost" type="button" @click="pickOutput">
            {{ $t('common.choose') }}
          </button>
        </div>
      </div>

      <div class="field">
        <label>{{ $t('encrypt.password') }}</label>
        <input
          v-model="password"
          type="password"
          autocomplete="new-password"
          :placeholder="$t('encrypt.passwordPlaceholder')"
        />
      </div>

      <!-- A switch, not a per-drop dialog: the check never blocks anything by
           itself, so asking before every batch was pure friction. On: an
           unplayable source stops in the queue and waits for a choice. Off:
           nothing is probed. -->
      <div class="switch-row stream-switch">
        <div>
          <div class="label">{{ $t('encrypt.streamCheck') }}</div>
          <div class="desc">{{ $t('encrypt.streamCheckHint') }}</div>
        </div>
        <input
          v-model="streamCheck"
          type="checkbox"
          class="toggle"
          :aria-label="$t('encrypt.streamCheck')"
        />
      </div>
    </section>

    <section v-if="view === 'encrypt' && mode === 'files'" class="dropzone" :class="{ ready: !!outputDir }" @dragover.prevent @drop.prevent="onDrop">
      <div class="drop-inner">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
          <path d="M12 16V5" />
          <path d="M8 9l4-4 4 4" />
          <path d="M4 16v2.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V16" />
        </svg>
        <strong>{{ $t('encrypt.dropTitle') }}</strong>
        <span>{{ outputDir ? $t('encrypt.dropReady') : $t('encrypt.dropIdle') }}</span>
        <div class="row" style="margin-top: 6px">
          <button class="ghost" type="button" @click="pickFiles">
            {{ $t('encrypt.pickFiles') }}
          </button>
          <button class="ghost" type="button" @click="pickFolder">
            {{ $t('common.pickFolder') }}
          </button>
        </div>
      </div>
    </section>

    <section v-if="view === 'encrypt' && mode === 'files'" class="card">
      <div class="row between">
        <h3 style="margin: 0">{{ $t('encrypt.queue') }}</h3>
        <div class="row" style="gap: 8px">
          <span class="badge">
            {{ $t('encrypt.queueCount', { running: runningCount, total: jobs.items.length }) }}
          </span>
          <!-- Nothing starts on its own: the queue is a staging area, and a
               re-encode decision should not be made by a timer. -->
          <button
            v-if="stagedCount"
            class="primary"
            type="button"
            @click="startAll"
          >
            {{ $t('encrypt.startAll', { count: stagedCount }) }}
          </button>
        </div>
      </div>

      <p v-if="!jobs.items.length" class="hint" style="margin: 12px 0 0">
        {{ $t('encrypt.queueEmpty') }}
      </p>

      <ul v-else class="jobs">
        <li v-for="job in jobs.items" :key="job.id" class="job">
          <div class="job-head">
            <span class="job-name" :title="job.name">{{ job.name }}</span>
            <span v-if="job.hasCover" class="badge cover-badge">{{ $t('encrypt.coverBadge') }}</span>
            <span class="badge" :class="statusTone(job.status)">{{ statusLabel(job) }}</span>
            <button
              v-if="isActive(job)"
              class="ghost tiny"
              type="button"
              @click="cancel(job)"
            >
              {{ $t('common.cancel') }}
            </button>
          </div>

          <!-- Scanning has no denominator worth trusting: the tree has not been
               counted, and counting it first would double the walk. A sweep says
               "working", and the counters beside it say what has been found. -->
          <div v-if="job.status === 'scanning'" class="bar scanning">
            <div class="fill" />
          </div>

          <div v-else-if="!isStaged(job)" class="bar">
            <div
              class="fill"
              :class="{ failed: job.status === 'failed' }"
              :style="{ width: percent(job) + '%' }"
            />
          </div>
          <div v-if="job.status === 'scanning'" class="job-meta">
            <span v-if="job.scanFiles">
              {{ $t('encrypt.scanFound', { count: job.scanFiles }) }}
            </span>
            <span v-if="job.scanBytes" class="mono">{{ formatSize(job.scanBytes) }}</span>
            <span v-if="job.probeTotal" class="mono">
              {{ $t('encrypt.probeProgress', { done: job.probeDone, total: job.probeTotal }) }}
            </span>
            <span v-if="job.currentFile" class="current" :title="job.currentFile">{{ job.currentFile }}</span>
          </div>

          <div v-else-if="!isStaged(job)" class="job-meta">
            <span class="mono">{{ percent(job) }}%</span>
            <span v-if="job.totalFiles > 1">
              {{ $t('encrypt.fileProgress', { done: job.doneFiles, total: job.totalFiles }) }}
            </span>
            <span v-if="job.currentFile" class="current" :title="job.currentFile">{{ job.currentFile }}</span>
            <span v-if="job.error" class="err">{{ job.error }}</span>
          </div>

          <!-- A staged row shows what it will do instead of an empty bar: the
               file count and total size are the useful facts before it runs. -->
          <div v-else class="job-meta">
            <span v-if="job.totalFiles > 1">
              {{ $t('encrypt.fileCount', { count: job.totalFiles }) }}
            </span>
            <span v-if="job.totalBytes" class="mono">{{ formatSize(job.totalBytes) }}</span>
          </div>

          <!-- Per-row controls, only while the row is still staged: a cover is a
               per-file choice, so picking one here must not stamp the rest. -->
          <div v-if="isStaged(job)" class="row job-actions">
            <!-- A folder has no single cover to pick: it opens the file list
                 instead, where each file gets its own. -->
            <template v-if="job.coverables?.length">
              <button class="ghost sm" type="button" @click="openCovers(job)">
                {{ $t('encrypt.coverPerFile', { count: job.coverables.length }) }}
              </button>
              <span v-if="coverCount(job)" class="meta">
                {{ $t('encrypt.coverChosen', { count: coverCount(job) }) }}
              </span>
            </template>
            <template v-else-if="job.coverable">
              <button class="ghost sm" type="button" @click="pickJobCover(job)">
                {{ job.coverPath ? $t('encrypt.coverChange') : $t('encrypt.coverChoose') }}
              </button>
              <button
                v-if="job.coverPath"
                class="ghost sm"
                type="button"
                @click="clearJobCover(job)"
              >
                {{ $t('encrypt.coverClear') }}
              </button>
            </template>
            <!-- The scan found sources that will not stream. One button opens a
                 window that lists them, because a single job-wide answer cannot
                 say "these three yes, that one no". -->
            <button
              v-if="job.streamIssues?.length"
              class="ghost sm"
              type="button"
              @click="openTranscode(job)"
            >
              {{ $t('encrypt.streamChoose', { count: job.streamIssues.length }) }}
            </button>
            <span v-if="transcodeCount(job)" class="meta">
              {{ $t('encrypt.transcodeSummary', { count: transcodeCount(job) }) }}
            </span>
            <button class="primary sm" type="button" @click="start(job)">
              {{ $t('encrypt.startOne') }}
            </button>
          </div>
        </li>
      </ul>
    </section>


    <!-- The text converter belongs to both directions: encrypting makes a
         copyable token, decrypting turns one back into plaintext. -->
    <section v-else-if="mode === 'text'" class="card">
      <div class="field">
        <label>{{ view === 'decrypt' ? $t('decrypt.password') : $t('encrypt.password') }}</label>
        <input
          v-model="textPassword"
          type="password"
          autocomplete="off"
          :placeholder="$t('encrypt.passwordPlaceholder')"
        />
        <span class="meta">{{ $t('encrypt.passwordHintText') }}</span>
      </div>

      <div class="field">
        <label>{{ $t('encrypt.content') }}</label>
        <textarea
          v-model="textInput"
          rows="7"
          spellcheck="false"
          :placeholder="view === 'decrypt' ? $t('encrypt.contentPlaceholderDecrypt') : $t('encrypt.contentPlaceholder')"
        />
      </div>

      <div class="row">
        <button
          class="primary"
          type="button"
          :disabled="converting"
          @click="convert(view === 'decrypt' ? 'decrypt' : 'encrypt')"
        >
          {{ view === 'decrypt' ? $t('encrypt.decrypt') : $t('encrypt.encrypt') }}
        </button>
        <span v-if="converting" class="meta">{{ $t('common.processing') }}</span>
      </div>

      <p v-if="textError" class="text-error">{{ textError }}</p>

      <div v-if="textOutput" class="text-result">
        <div class="row between">
          <label>{{ $t('encrypt.result') }}</label>
          <div class="row">
            <span class="meta">{{ $t('encrypt.chars', { count: textOutput.length }) }}</span>
            <button class="ghost tiny" type="button" @click="copyResult">
              {{ $t('encrypt.copy') }}
            </button>
          </div>
        </div>
        <textarea class="result mono" :value="textOutput" rows="6" readonly />
      </div>
    </section>

    <DecryptPanel
      v-if="view === 'decrypt' && mode === 'files'"
      v-model:password="decryptPassword"
    />

    <!-- Both lists live in their own windows. Inline, a folder of three hundred
         episodes pushed the row's own controls off the panel and turned the
         queue into a wall of filenames. -->
    <CoverDialog
      :visible="!!coverJob"
      :job="coverJob"
      @cancel="coverJob = null"
      @changed="onDialogChanged"
    />
    <TranscodeDialog
      :visible="!!transcodeJob"
      :job="transcodeJob"
      @cancel="transcodeJob = null"
      @changed="onDialogChanged"
    />
  </div>
</template>

<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { attempt, patchSettings, session, toast } from '../state/session.js'
import { t } from '../i18n.js'
import CoverDialog from '../components/CoverDialog.vue'
import DecryptPanel from '../components/DecryptPanel.vue'
import SegmentSwitch from '../components/SegmentSwitch.vue'
import TranscodeDialog from '../components/TranscodeDialog.vue'
import { formatSize, statusTone } from '../utils/job-display.js'
import {
  activeCount,
  addJob,
  cancelJob,
  clearFinished,
  jobs,
  percent,
  setJobCover,
  stagedCount as stagedJobCount,
  startAllJobs,
  startJob,
  subscribeJobs,
  unsubscribeJobs,
} from '../state/jobs.js'

const password = ref('')
const outputDir = computed(() => session.settings?.encrypt?.outputDir || '')

/**
 * The workspace switch for the pre-encryption stream check.
 *
 * A switch rather than a dialog: the check never blocks anything, so making the
 * user dismiss a warning before every batch was pure friction. When on, the
 * queue row says what will not play; when off, nothing is probed at all.
 */
const streamCheck = computed({
  get: () => !session.settings?.encrypt?.skipStreamCheck,
  set: (value) => {
    attempt(() => patchSettings({ encrypt: { skipStreamCheck: !value } }))
  },
})

/**
 * Which direction this page works in.
 *
 * Both directions use the same container format, folder picker and queue idiom,
 * so they share one page: a second sidebar entry would only duplicate them.
 */
const view = ref('encrypt')

/** The switch above the page head: the two directions of the same format. */
const viewOptions = computed(() => [
  { value: 'encrypt', label: t('encrypt.tabEncrypt') },
  { value: 'decrypt', label: t('encrypt.tabDecrypt') },
])

// Two workspaces in one page: file containers and short text tokens.
const mode = ref('files')
const textInput = ref('')
const textOutput = ref('')
const textError = ref('')
const converting = ref(false)

async function convert(direction) {
  if (converting.value) return
  const source = textInput.value.trim()
  if (!source) {
    textOutput.value = ''
    textError.value = t('encrypt.missingInput')
    return
  }

  // Same rule as file encryption: the password is typed, never inherited from
  // the active profile.
  if (direction === 'encrypt' && !textPassword.value) {
    textOutput.value = ''
    textError.value = t('encrypt.needPassword')
    return
  }

  converting.value = true
  textError.value = ''
  try {
    const res = await window.ske.text.convert({
      direction,
      text: source,
      password: textPassword.value,
    })
    if (!res?.ok) throw new Error(res?.error || t('encrypt.convertFailed'))
    textOutput.value = res.text
  } catch (err) {
    textOutput.value = ''
    textError.value = err.message
  } finally {
    converting.value = false
  }
}

async function copyResult() {
  if (!textOutput.value) return
  await attempt(() => window.ske.clipboard.write(textOutput.value), {
    success: t('encrypt.copied'),
  })
}

const runningCount = computed(() => activeCount())
/** Rows waiting to be started, for the "start all" button. */
const stagedCount = computed(() => stagedJobCount())
const finishedCount = computed(
  () => jobs.items.filter((job) => ['done', 'failed', 'cancelled'].includes(job.status)).length,
)

onMounted(subscribeJobs)
onUnmounted(unsubscribeJobs)

function isActive(job) {
  return ['scanning', 'ready', 'blocked', 'queued', 'running'].includes(job.status)
}

/** Still in the staging area: the user can still change cover or start it. */
function isStaged(job) {
  return ['ready', 'blocked'].includes(job.status)
}

function statusLabel(job) {
  switch (job.status) {
    case 'scanning':
      return t('encrypt.statusScanning')
    case 'ready':
      return t('encrypt.statusReady')
    case 'blocked':
      // Waiting on a decision about re-encoding, not on a worker slot.
      return t('encrypt.statusBlocked')
    case 'queued':
      // A job that was told to re-encode says so while it waits for a slot.
      return transcodeCount(job)
        ? t('encrypt.statusQueuedTranscode')
        : t('common.statusQueued')
    case 'running':
      if (job.phase === 'transcoding') return t('encrypt.statusTranscoding')
      return t('encrypt.statusRunning')
    case 'done':
      return t('common.statusDone')
    case 'cancelled':
      return t('common.statusCancelled')
    default:
      return t('common.statusFailed')
  }
}

async function start(job) {
  // The form is checked here, at the moment of encrypting, not when files were picked.
  if (!outputDir.value) {
    toast(t('encrypt.needOutputDir'), 'error')
    return
  }
  if (!password.value) {
    toast(t('encrypt.needPassword'), 'error')
    return
  }
  try {
    await startJob(job.id, { destDir: outputDir.value, password: password.value })
  } catch (err) {
    toast(err.message, 'error')
  }
}

async function startAll() {
  if (!outputDir.value) {
    toast(t('encrypt.needOutputDir'), 'error')
    return
  }
  if (!password.value) {
    toast(t('encrypt.needPassword'), 'error')
    return
  }
  try {
    const count = await startAllJobs({ destDir: outputDir.value, password: password.value })
    if (count) toast(t('encrypt.startedCount', { count }), 'ok')
  } catch (err) {
    toast(err.message, 'error')
  }
}

/**
 * Pick a cover for one queued row.
 *
 * Per row rather than per batch: the queue holds unrelated files, and one image
 * should not silently become the preview for all of them.
 */
async function pickJobCover(job) {
  const res = await window.ske.dialog.pickCover()
  if (!res?.ok || !res.path) return
  try {
    await setJobCover(job.id, res.path)
  } catch (err) {
    toast(err.message, 'error')
  }
}

async function clearJobCover(job) {
  try {
    await setJobCover(job.id, null)
  } catch (err) {
    toast(err.message, 'error')
  }
}

/**
 * The row whose cover window is open, and the one whose transcode window is.
 *
 * Both used to be inline lists inside the queue row, which pushed the row's own
 * controls off the bottom of the panel and made the queue grow with the number
 * of files. A dialog keeps the queue scannable and gives the list its own space.
 */
const coverJob = ref(null)
const transcodeJob = ref(null)

/**
 * Re-read the row from the queue after a dialog changes it.
 *
 * The dialogs call the main process through `state/jobs.js`, which replaces
 * `jobs.items` wholesale. Re-pointing the open dialog at the new object is what
 * makes the change show up without closing and reopening it.
 */
function onDialogChanged() {
  // The id is read before the lookup, because the lookup may clear the ref and
  // reading `.id` off null is how this throws instead of refreshing.
  const coverId = coverJob.value?.id
  if (coverId) {
    coverJob.value = jobs.items.find((j) => j.id === coverId) || null
  }
  const transcodeId = transcodeJob.value?.id
  if (transcodeId) {
    transcodeJob.value = jobs.items.find((j) => j.id === transcodeId) || null
  }
}

function openCovers(job) {
  coverJob.value = job
}

function openTranscode(job) {
  transcodeJob.value = job
}

/** How many files in this row already have a cover, for the row's summary. */
function coverCount(job) {
  return (job.coverables || []).filter((file) => file.hasCover).length
}

/** How many flagged files the user asked to re-encode, for the row's summary. */
function transcodeCount(job) {
  const actions = job.streamActions || {}
  return (job.streamIssues || []).filter((issue) => actions[issue.path] === 'transcode').length
}



async function pickOutput() {
  const res = await window.ske.dialog.pickDirectory()
  if (!res?.ok || !res.path) return
  await attempt(() => patchSettings({ encrypt: { outputDir: res.path } }))
}

async function enqueue(paths) {
  if (!paths.length) return

  let queued = 0
  // A cover only makes sense for a single file: a folder job samples each video
  for (const srcPath of paths) {
    try {
      // Adding stages the row: the scan runs, then the job waits for the user
      // to press encrypt. Nothing starts on its own.
      //
      // No cover is passed here: it is chosen per row, once the row exists.
      await addJob({
        srcPath,
        destDir: outputDir.value,
        password: password.value || '',
      })
      queued += 1
    } catch (err) {
      toast(err.message, 'error')
    }
  }

  if (queued) toast(t('encrypt.staged', { count: queued }), 'ok')
}

async function pickFiles() {
  // Encrypting takes plaintext sources, so this must not use the `.ske` picker.
  const res = await window.ske.dialog.pickSourceFiles()
  if (res?.ok && res.paths?.length) enqueue(res.paths)
}

async function pickFolder() {
  const res = await window.ske.dialog.pickDirectory()
  if (res?.ok && res.path) enqueue([res.path])
}

function onDrop(event) {
  // Electron 32 removed File.path; the bridged webUtils call is the only way
  // to turn a dropped File into a real path.
  const paths = [...event.dataTransfer.files]
    .map((file) => window.ske.files.pathForFile(file))
    .filter(Boolean)

  if (!paths.length) {
    toast(t('common.dropUnreadable'), 'error')
    return
  }
  enqueue(paths)
}

async function cancel(job) {
  await attempt(() => cancelJob(job.id))
}

async function clear() {
  await attempt(clearFinished)
}

// --- shared password ------------------------------------------------------

/**
 * The decryption password.
 *
 * Kept here rather than inside the panel because the text converter shares it:
 * one field for both directions, so filling it once covers both sides of the
 * switch. The panel edits the same value through `v-model:password`.
 */
const decryptPassword = ref('')

/** The text converter's field: whichever password the current direction owns. */
const textPassword = computed({
  get: () => (view.value === 'decrypt' ? decryptPassword.value : password.value),
  set: (value) => {
    if (view.value === 'decrypt') decryptPassword.value = value
    else password.value = value
  },
})
</script>

<style scoped>
.settings {
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr);
  gap: 4px 20px;
  align-items: start;
}

/* The switch sits at the far end of its row, the same idiom as Settings: label
   and description on the left, control at the right edge. It only needs to span
   both grid columns here, because this card is a two-column form. */
.stream-switch {
  grid-column: 1 / -1;
}

.cover-badge {
  background: color-mix(in srgb, var(--accent) 16%, transparent);
  color: var(--accent-strong);
}

.dropzone {
  border: 1px dashed var(--line);
  border-radius: var(--radius-lg);
  background: var(--bg-elevated);
  padding: 38px 24px;
  text-align: center;
  margin: 14px 0;
  transition: border-color 0.15s ease, background 0.15s ease;
}

.dropzone.ready:hover {
  border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  background: var(--panel-hover);
}

.drop-inner {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 7px;
}

.drop-inner svg {
  width: 28px;
  height: 28px;
  color: var(--accent);
  opacity: 0.85;
}

.drop-inner strong {
  font-size: 13.5px;
}

.drop-inner span {
  font-size: 12px;
  color: var(--muted);
}

/* Per-row controls, only while the row is still staged. */
.job-actions {
  margin-top: 10px;
  gap: 8px;
}

.between {
  justify-content: space-between;
}

.jobs {
  list-style: none;
  margin: 12px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.job {
  border-top: 1px solid var(--line-soft);
  padding-top: 12px;
}

.job:first-child {
  border-top: 0;
  padding-top: 0;
}

.job-head {
  display: flex;
  align-items: center;
  gap: 10px;
}

.job-name {
  flex: 1;
  min-width: 0;
  font-size: 12.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tiny {
  padding: 3px 9px;
  font-size: 11.5px;
}

.bar {
  height: 5px;
  border-radius: 999px;
  background: var(--bg-elevated);
  overflow: hidden;
  margin: 9px 0 7px;
}

.fill {
  height: 100%;
  background: linear-gradient(90deg, #1d4ed8, var(--accent));
  transition: width 0.2s ease;
}

.fill.failed {
  background: var(--danger);
}

/* An indeterminate sweep for the scan. The tree has not been counted, so a
   percentage would be invented; the bar moves to prove the job is alive and the
   counters beside it carry the actual numbers. */
.bar.scanning .fill {
  width: 35%;
  animation: sweep 1.15s ease-in-out infinite;
}

@keyframes sweep {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(300%); }
}

/* Respect a user who asked for less motion: hold a partial bar instead. */
@media (prefers-reduced-motion: reduce) {
  .bar.scanning .fill {
    width: 100%;
    animation: none;
    opacity: 0.45;
  }
}

.job-meta {
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 11px;
  color: var(--muted);
}

.job-meta .current {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 40%;
}

.job-meta .err {
  color: var(--danger);
}

.segmented {
  display: flex;
  gap: 2px;
  padding: 3px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--bg-elevated);
}

.segmented button {
  border: 0;
  border-radius: 999px;
  padding: 5px 14px;
  font-size: 12px;
  color: var(--muted);
}

.segmented button.on {
  background: color-mix(in srgb, var(--accent) 18%, var(--panel));
  color: var(--accent-strong);
  font-weight: 600;
}

/* Textareas share the global field chrome in `styles.css`. */

.text-error {
  margin: 12px 0 0;
  font-size: 12px;
  color: var(--danger);
}

.text-result {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--line-soft);
}

.text-result label {
  font-size: 12px;
  color: var(--text-dim);
}

.text-result .result {
  font-family: var(--mono);
  font-size: 12.5px;
}
</style>
