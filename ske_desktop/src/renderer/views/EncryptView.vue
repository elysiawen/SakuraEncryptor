<template>
  <div class="page">
    <!-- Two directions of the same format, so one page with a switch instead of
         two nearly identical entries in the sidebar. -->
    <div class="switch">
      <button
        type="button"
        :aria-pressed="view === 'encrypt'"
        :class="{ on: view === 'encrypt' }"
        @click="view = 'encrypt'"
      >
        {{ $t('encrypt.tabEncrypt') }}
      </button>
      <button
        type="button"
        :aria-pressed="view === 'decrypt'"
        :class="{ on: view === 'decrypt' }"
        @click="view = 'decrypt'"
      >
        {{ $t('encrypt.tabDecrypt') }}
      </button>
    </div>

    <div class="page-head">
      <div>
        <h2>{{ view === 'decrypt' ? $t('encrypt.decryptTitle') : $t('encrypt.title') }}</h2>
        <p v-if="mode === 'files' && view === 'decrypt'">{{ $t('encrypt.decryptSubtitle') }}</p>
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
          {{ $t('encrypt.clearFinished') }}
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
            :placeholder="$t('encrypt.outputDirPlaceholder')"
          />
          <button class="ghost" type="button" @click="pickOutput">
            {{ $t('encrypt.choose') }}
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
            {{ $t('encrypt.pickFolder') }}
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
            <span class="badge" :class="statusClass(job)">{{ statusLabel(job) }}</span>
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
        <label>{{ view === 'decrypt' ? $t('encrypt.decryptPassword') : $t('encrypt.password') }}</label>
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

    <!-- Decrypting is the mirror flow: containers in, plaintext out. The rows are
         the download queue's own, which is already "one container → one file",
         so progress, cancel and reveal all behave the same here. -->
    <template v-if="view === 'decrypt' && mode === 'files'">
      <section class="card settings">
        <div class="field">
          <label>{{ $t('encrypt.decryptOutputDir') }}</label>
          <div class="row">
            <input
              class="grow"
              :value="decryptOutputDir"
              readonly
              :placeholder="$t('encrypt.outputDirPlaceholder')"
            />
            <button class="ghost" type="button" @click="pickDecryptOutput">
              {{ $t('encrypt.choose') }}
            </button>
          </div>
        </div>

        <div class="field">
          <label>{{ $t('encrypt.decryptPassword') }}</label>
          <input
            v-model="decryptPassword"
            type="password"
            autocomplete="off"
            :placeholder="$t('encrypt.decryptPasswordPlaceholder')"
          />
        </div>
      </section>

      <section
        class="dropzone"
        :class="{ ready: !!decryptOutputDir }"
        @dragover.prevent
        @drop.prevent="onDropDecrypt"
      >
        <div class="drop-inner">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
            <path d="M12 8v11" />
            <path d="M8 15l4 4 4-4" />
            <path d="M4 6.5A1.5 1.5 0 0 1 5.5 5h13A1.5 1.5 0 0 1 20 6.5V9" />
          </svg>
          <strong>{{ $t('encrypt.decryptDropTitle') }}</strong>
          <span>{{ decryptOutputDir ? $t('encrypt.decryptDropReady') : $t('encrypt.decryptDropIdle') }}</span>
          <div class="row" style="margin-top: 6px">
            <button class="ghost" type="button" @click="pickContainers">
              {{ $t('encrypt.decryptPick') }}
            </button>
            <button class="ghost" type="button" @click="pickDecryptFolder">
              {{ $t('encrypt.pickFolder') }}
            </button>
          </div>
        </div>
      </section>

      <section class="card">
        <div class="row between">
          <h3 style="margin: 0">{{ $t('encrypt.decryptQueue') }}</h3>
          <div class="row" style="gap: 8px">
            <span class="badge">{{ decryptRows.length }}</span>
            <!-- Finished rows pile up otherwise: a long session would keep every
                 decrypted file it ever saw on screen. -->
            <button
              v-if="decryptFinishedCount"
              class="ghost"
              type="button"
              @click="clearDecryptRows"
            >
              {{ $t('encrypt.clearFinished') }}
            </button>
            <!-- Nothing starts on its own: choosing files is separate from
                 deciding to run them. -->
            <button
              v-if="decryptPending.length"
              class="primary"
              type="button"
              @click="startPendingNow"
            >
              {{ $t('encrypt.decryptStart', { count: decryptPending.length }) }}
            </button>
          </div>
        </div>

        <p v-if="!decryptRows.length" class="hint" style="margin: 12px 0 0">
          {{ $t('encrypt.decryptEmpty') }}
        </p>

        <ul v-else class="jobs">
          <li v-for="row in decryptRows" :key="row.id" class="job">
            <div class="job-head">
              <span class="job-name" :title="row.outPath || row.name">
                {{ rowLabel(row) }}
              </span>
              <span v-if="row.pending" class="wait-note">
                {{ $t('encrypt.decryptWaiting') }}
              </span>
              <span v-else class="badge" :class="statusClass(row)">
                {{ downloadStatusLabel(row) }}
              </span>
              <button
                v-if="row.pending"
                class="ghost tiny"
                type="button"
                @click="forgetPending(row)"
              >
                {{ $t('common.cancel') }}
              </button>
              <button
                v-else-if="row.status === 'queued' || row.status === 'running'"
                class="ghost tiny"
                type="button"
                @click="cancelDecryptRow(row)"
              >
                {{ $t('common.cancel') }}
              </button>
              <button
                v-else-if="row.status === 'done'"
                class="ghost tiny"
                type="button"
                @click="revealDecryptRow(row)"
              >
                {{ $t('transfers.reveal') }}
              </button>
            </div>

            <!-- A waiting row has nothing to measure yet: the hint explains what
                 it is waiting for instead of showing an empty bar. -->
            <div v-if="!row.pending" class="bar">
              <div
                class="fill"
                :class="{ failed: row.status === 'failed' }"
                :style="{ width: downloadPercent(row) + '%' }"
              />
            </div>
            <div class="job-meta">
              <template v-if="row.pending">
                <span>{{ $t('encrypt.decryptWaitingHint') }}</span>
                <!-- The cover choice sits on the second line: a single container
                     gets a checkbox, a folder opens the per-file window. -->
                <label v-if="row.hasCover" class="export-cover">
                  <input
                    type="checkbox"
                    :checked="row.covers.length > 0"
                    @change="toggleExportCover(row.path)"
                  />
                  {{ $t('encrypt.coverExport') }}
                </label>
                <button
                  v-else-if="coverTotal(row)"
                  class="cover-link"
                  type="button"
                  @click="openCoverExport(row.path)"
                >
                  {{ $t('encrypt.coverExportPick', { selected: row.covers.length, total: coverTotal(row) }) }}
                </button>
              </template>              <template v-else>
                <span class="mono">{{ downloadPercent(row) }}%</span>
                <span v-if="row.totalBytes" class="mono">{{ formatSize(row.totalBytes) }}</span>
                <span v-if="row.error" class="err">{{ row.error }}</span>
              </template>
            </div>
          </li>
        </ul>
      </section>
    </template>

    <CoverExportDialog
      :visible="coverExportOpen"
      :entries="coverEntries"
      @cancel="cancelCoverExport"
      @confirm="confirmCoverExport"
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
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { attempt, patchSettings, session, toast } from '../state/session.js'
import {
  cancelDownload,
  clearDownloads,
  downloads,
  enqueueTreeDownload,
  revealDownload,
  scanContainerCovers,
  workbenchDecryptIds,
  workbenchDecryptPending,
} from '../state/downloads.js'
import { t } from '../i18n.js'
import CoverExportDialog from '../components/CoverExportDialog.vue'
import CoverDialog from '../components/CoverDialog.vue'
import TranscodeDialog from '../components/TranscodeDialog.vue'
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

/** Human-readable byte size, for the staged rows that have no progress yet. */
function formatSize(bytes) {
  if (!bytes) return ''
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value < 10 && unit > 0 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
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
        : t('encrypt.statusQueued')
    case 'running':
      if (job.phase === 'transcoding') return t('encrypt.statusTranscoding')
      return t('encrypt.statusRunning')
    case 'done':
      return t('encrypt.statusDone')
    case 'cancelled':
      return t('encrypt.statusCancelled')
    default:
      return t('encrypt.statusFailed')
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


function statusClass(job) {
  if (job.status === 'done') return 'ok'
  if (job.status === 'failed') return 'warn'
  return ''
}

/**
 * Localized reason for a `streamIssue`, matching the upload dialog's wording.
 *
 * Explicit branches rather than a lookup table: the audit script only sees
 * literal translate calls, and a key behind a variable is a key nobody can
 * check for staleness later.
 */
function streamReason(issue) {
  const container = (issue.container || '').toUpperCase()
  switch (issue.reason) {
    case 'container':
      return t('browse.streamReasonContainer', { container })
    case 'video-codec':
      return t('browse.streamReasonVideo', { video: issue.videoCodec || '—' })
    case 'audio-codec':
      return t('browse.streamReasonAudio', { audio: issue.audioCodec || '—' })
    case 'keyframes':
      return t('browse.streamReasonKeyframes', { gop: (issue.gopSec || 0).toFixed(0) })
    case 'fragmented':
      return t('browse.streamReasonFragmented')
    case 'unreadable':
      return t('browse.streamReasonUnreadable')
    case 'no-video':
      return t('browse.streamReasonNoVideo')
    default:
      return t('browse.streamReasonOther')
  }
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
    toast(t('encrypt.dropUnreadable'), 'error')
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

// --- decrypt --------------------------------------------------------------

const decryptPassword = ref('')
const decryptOutputDir = computed(() => session.settings?.decrypt?.outputDir || '')

/**
 * Containers picked before the form is complete.
 *
 * Picking files must not be blocked by an empty folder or password — the user may
 * well choose first and fill the folder next. Everything chosen waits here, and
 * the checks that matter (somewhere to write, a password to open it) run at the
 * moment a container is actually handed over for decryption.
 *
 * The list itself lives in `state/downloads.js` so it survives navigation.
 */
const decryptPending = workbenchDecryptPending

const decryptRows = computed(() => [
  ...decryptPending.map((item) => ({
    id: item.key,
    path: item.path,
    name: item.name,
    hasCover: item.hasCover,
    coverEntries: item.coverEntries,
    covers: item.covers,
    pending: true,
    status: 'pending',
    totalBytes: 0,
    doneBytes: 0,
    outPath: '',
    error: '',
  })),
  ...downloads.items.filter((row) => workbenchDecryptIds.has(row.id)),
])

/** How many rows have nothing left to do; the cleanup button shows when > 0. */
const decryptFinishedCount = computed(
  () => decryptRows.value.filter((row) => !row.pending && ['done', 'failed', 'cancelled'].includes(row.status)).length,
)

/**
 * Forget the finished rows.
 *
 * The panel owns its ids, so it drops them first; the shared queue then clears
 * its own finished entries, which is what the transfers page shows as well.
 */
async function clearDecryptRows() {
  for (const row of decryptRows.value) {
    if (!row.pending && ['done', 'failed', 'cancelled'].includes(row.status)) {
      workbenchDecryptIds.delete(row.id)
    }
  }
  await attempt(() => clearDownloads())
}

/**
 * The text converter's password.
 *
 * One field for both directions: decrypting text shares the password with
 * decrypting files, so filling it once covers both sides of the switch.
 */
const textPassword = computed({
  get: () => (view.value === 'decrypt' ? decryptPassword.value : password.value),
  set: (value) => {
    if (view.value === 'decrypt') decryptPassword.value = value
    else password.value = value
  },
})

async function pickDecryptOutput() {
  const res = await window.ske.dialog.pickDirectory()
  if (!res?.ok || !res.path) return
  await attempt(() => patchSettings({ decrypt: { outputDir: res.path } }))
}

/** Take the containers into the waiting list; running them is a separate click. */
async function acceptContainers(paths) {
  for (const srcPath of paths) {
    decryptPending.push({
      key: "decrypt-" + Date.now() + "-" + decryptPending.length,
      path: srcPath,
      name: srcPath.split(/[\\/]/).pop(),
      hasCover: false,
      coverEntries: [],
      covers: [],
      coversTouched: false,
    })
  }
  await refreshPendingCovers()
}

/**
 * Re-read the waiting paths: which containers they hold, which carry a preview,
 * and - once a password is typed - their real names.
 *
 * Runs again when the password changes, because names are encrypted: without one
 * the list can only show the tokens.
 */
async function refreshPendingCovers() {
  if (!decryptPending.length) return

  const entries = await scanContainerCovers(
    decryptPending.map((item) => item.path),
    decryptPassword.value,
  ).catch(() => [])

  for (const item of decryptPending) {
    const self = entries.find((entry) => entry.path === item.path)
    item.coverEntries = self ? [self] : entries.filter((entry) => isUnder(entry.path, item.path))
    item.hasCover = !!self?.hasCover
    // Keep what the user picked; the first sight of a container exports its cover.
    const chosen = new Set(item.covers)
    item.covers = item.coverEntries
      .filter((entry) => entry.hasCover && (!item.coversTouched || chosen.has(entry.path)))
      .map((entry) => entry.path)
  }
}

/** True when childPath sits inside parentPath. */
function isUnder(childPath, parentPath) {
  const separator = parentPath.includes("\\") ? "\\" : "/"
  const base = parentPath.endsWith(separator) ? parentPath : parentPath + separator
  return childPath.startsWith(base)
}

// Names decrypt only with the password, so the rows refresh when it is typed —
// once typing pauses, not per keystroke: each refresh reads every picked file.
let coverRefreshTimer = null
watch(decryptPassword, () => {
  clearTimeout(coverRefreshTimer)
  coverRefreshTimer = setTimeout(refreshPendingCovers, 400)
})

onUnmounted(() => clearTimeout(coverRefreshTimer))

/** The per-file cover choice for one waiting row, shown in its own window. */
const coverExportOpen = ref(false)
const coverEntries = ref([])
const coverTarget = ref("")

function openCoverExport(rowPath) {
  const item = decryptPending.find((entry) => entry.path === rowPath)
  if (!item || !item.coverEntries.length) return
  coverTarget.value = item.key
  coverEntries.value = item.coverEntries
  coverExportOpen.value = true
}

function cancelCoverExport() {
  coverExportOpen.value = false
}

function confirmCoverExport(coverPaths) {
  coverExportOpen.value = false
  const item = decryptPending.find((entry) => entry.key === coverTarget.value)
  if (!item) return
  item.coversTouched = true
  item.covers = coverPaths
}

/** Flip the row-level cover toggle for a single waiting container. */
function toggleExportCover(rowPath) {
  const item = decryptPending.find((entry) => entry.path === rowPath)
  if (!item) return
  item.coversTouched = true
  item.covers = item.covers.length
    ? []
    : item.coverEntries.filter((entry) => entry.hasCover).map((entry) => entry.path)
}

/** How many containers in this row carry a preview, for its button. */
function coverTotal(row) {
  return (row.coverEntries || []).filter((entry) => entry.hasCover).length
}

/**
 * Start the waiting containers.
 *
 * This is the only point that needs both the folder and the password, so it is
 * also the only place they are checked - picking files never asks for them.
 */
async function startPendingNow() {
  if (!decryptPending.length) return
  if (!decryptOutputDir.value) {
    toast(t("encrypt.decryptNeedOutputDir"), "error")
    return
  }
  if (!decryptPassword.value) {
    toast(t("encrypt.decryptNeedPassword"), "error")
    return
  }
  await startPending()
}

async function startPending() {
  const destDir = decryptOutputDir.value
  if (!destDir || !decryptPassword.value || !decryptPending.length) return

  const batch = decryptPending.splice(0)
  for (const item of batch) {
    try {
      // One path per row can be a container or a folder: main decides which,
      // and for a folder it also restores the (encrypted) folder names.
      const result = await enqueueTreeDownload({
        path: item.path,
        destDir,
        password: decryptPassword.value,
        // A reactive array cannot cross IPC: it is a Proxy, and the structured
        // clone fails with "An object could not be cloned."
        coverPaths: Array.from(item.covers),
      })
      for (const id of result.ids) workbenchDecryptIds.add(id)
      // The ids were added after the snapshot arrived, so nudge the computed
      // list once; later progress pushes keep it current on their own.
      downloads.items = downloads.items.slice()
    } catch (err) {
      toast(err.message, 'error')
    }
  }
}

async function pickContainers() {
  const res = await window.ske.dialog.pickContainers()
  if (res?.ok && res.paths?.length) acceptContainers(res.paths)
}

/**
 * Pick a whole folder to decrypt.
 *
 * Same destination as dropping one: the folder name and every container inside
 * are decrypted when the queue is started.
 */
async function pickDecryptFolder() {
  const res = await window.ske.dialog.pickDirectory()
  if (res?.ok && res.path) acceptContainers([res.path])
}

function onDropDecrypt(event) {
  const paths = [...event.dataTransfer.files]
    .map((file) => window.ske.files.pathForFile(file))
    .filter(Boolean)
  if (!paths.length) {
    toast(t('encrypt.dropUnreadable'), 'error')
    return
  }
  acceptContainers(paths)
}

/** Drop a waiting row the user no longer wants. */
function forgetPending(row) {
  const index = decryptPending.findIndex((item) => item.key === row.id)
  if (index >= 0) decryptPending.splice(index, 1)
}

function downloadPercent(row) {
  if (!row.totalBytes) return row.status === 'done' ? 100 : 0
  return Math.min(100, Math.round((row.doneBytes / row.totalBytes) * 100))
}

/**
 * The row's name while it is running, the real file name once it is written.
 *
 * Until the container is opened the only name available is the encrypted token,
 * which is what `row.name` holds.
 */
function rowLabel(row) {
  if (!row.outPath) return row.name
  return row.outPath.split(/[\\/]/).pop()
}

function downloadStatusLabel(row) {
  switch (row.status) {
    case 'queued':
      return t('encrypt.statusQueued')
    case 'running':
      return t('encrypt.decryptRunning')
    case 'done':
      return t('encrypt.statusDone')
    case 'cancelled':
      return t('encrypt.statusCancelled')
    default:
      return t('encrypt.statusFailed')
  }
}

async function cancelDecryptRow(row) {
  await attempt(() => cancelDownload(row.id))
}

async function revealDecryptRow(row) {
  await attempt(() => revealDownload(row.id))
}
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

/* Row-level cover choice: inline next to the status, like the queue row's own
   controls on the encryption side. */
/* A waiting row is not in a state yet, so it reads as quiet text instead of a
   badge competing with the buttons. */
.wait-note {
  color: var(--muted);
  font-size: 11px;
}

/* Text action, not a capsule: the cover choice sits inside the hint line and
   should not look like a third button. */
.cover-link {
  padding: 0;
  border: 0;
  background: none;
  color: var(--accent-strong);
  font-family: inherit;
  font-size: 11px;
  cursor: pointer;
}

.cover-link:hover {
  text-decoration: underline;
}

.export-cover {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--muted);
  font-size: 11px;
  cursor: pointer;
}

/* A checkbox is not a text field: undo the global 100% width and field padding. */
.export-cover input[type='checkbox'] {
  flex: 0 0 auto;
  width: 14px;
  height: 14px;
  margin: 0;
  padding: 0;
  cursor: pointer;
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

/* The page's switch: full width, because the direction is the first question
   this page asks. Same idiom as the configs page. */
.switch {
  display: flex;
  gap: 2px;
  width: 100%;
  padding: 3px;
  margin-bottom: 18px;
  background: var(--panel-hover);
  border: 1px solid var(--line-soft);
  border-radius: 10px;
}

.switch button {
  flex: 1;
  padding: 7px 18px;
  border: 0;
  border-radius: 8px;
  font-size: 12.5px;
  color: var(--muted);
  background: transparent;
  cursor: pointer;
  transition:
    color 0.15s ease,
    background 0.15s ease,
    box-shadow 0.15s ease;
}

.switch button:hover {
  color: var(--text);
}

.switch button.on {
  color: var(--accent-strong);
  background: color-mix(in srgb, var(--accent) 16%, var(--panel));
  font-weight: 600;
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
