<!--
  The decrypt half of the workbench: containers in, plaintext out.

  The rows are the download queue's own — that queue is already "one container →
  one file", so progress, cancel and reveal behave the same here as on the
  transfers page. What is specific to this panel is the staging list: files are
  picked first and only run once the folder and the password are filled in.
-->
<template>
  <section class="card settings">
    <div class="field">
      <label>{{ $t('decrypt.outputDir') }}</label>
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
      <label>{{ $t('decrypt.password') }}</label>
      <input
        v-model="password"
        type="password"
        autocomplete="off"
        :placeholder="$t('decrypt.passwordPlaceholder')"
      />
    </div>
  </section>

  <section
    class="dropzone"
    :class="{ ready: !!outputDir }"
    @dragover.prevent
    @drop.prevent="onDrop"
  >
    <div class="drop-inner">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
        <path d="M12 8v11" />
        <path d="M8 15l4 4 4-4" />
        <path d="M4 6.5A1.5 1.5 0 0 1 5.5 5h13A1.5 1.5 0 0 1 20 6.5V9" />
      </svg>
      <strong>{{ $t('decrypt.dropTitle') }}</strong>
      <span>{{ outputDir ? $t('decrypt.dropReady') : $t('decrypt.dropIdle') }}</span>
      <div class="row" style="margin-top: 6px">
        <button class="ghost" type="button" @click="pickContainers">
          {{ $t('decrypt.pick') }}
        </button>
        <button class="ghost" type="button" @click="pickFolder">
          {{ $t('common.pickFolder') }}
        </button>
      </div>
    </div>
  </section>

  <section class="card">
    <div class="row between">
      <h3 style="margin: 0">{{ $t('decrypt.queue') }}</h3>
      <div class="row" style="gap: 8px">
        <span class="badge">{{ rows.length }}</span>
        <!-- Finished rows pile up otherwise: a long session would keep every
             decrypted file it ever saw on screen. -->
        <button v-if="finishedCount" class="ghost" type="button" @click="clearFinishedRows">
          {{ $t('common.clearFinished') }}
        </button>
        <!-- Nothing starts on its own: choosing files is separate from
             deciding to run them. -->
        <button v-if="pending.length" class="primary" type="button" @click="startPendingNow">
          {{ $t('decrypt.start', { count: pending.length }) }}
        </button>
      </div>
    </div>

    <p v-if="!rows.length" class="hint" style="margin: 12px 0 0">
      {{ $t('decrypt.empty') }}
    </p>

    <ul v-else class="jobs">
      <li v-for="row in rows" :key="row.id" class="job">
        <div class="job-head">
          <span class="job-name" :title="row.outPath || row.name">
            {{ rowLabel(row) }}
          </span>
          <span v-if="row.pending" class="wait-note">
            {{ $t('decrypt.waiting') }}
          </span>
          <span v-else class="badge" :class="statusTone(row.status)">
            {{ statusLabel(row) }}
          </span>
          <button v-if="row.pending" class="ghost tiny" type="button" @click="forget(row.id)">
            {{ $t('common.cancel') }}
          </button>
          <button
            v-else-if="row.status === 'queued' || row.status === 'running'"
            class="ghost tiny"
            type="button"
            @click="cancelRow(row)"
          >
            {{ $t('common.cancel') }}
          </button>
          <button
            v-else-if="row.status === 'done'"
            class="ghost tiny"
            type="button"
            @click="revealRow(row)"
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
            <span>{{ $t('decrypt.waitingHint') }}</span>
            <!-- The cover choice sits on the second line: a single container
                 gets a checkbox, a folder opens the per-file window. -->
            <label v-if="row.hasCover" class="export-cover">
              <input
                type="checkbox"
                :checked="row.covers.length > 0"
                @change="toggleCover(row.path)"
              />
              {{ $t('decrypt.coverExport') }}
            </label>
            <button
              v-else-if="coverTotal(row)"
              class="cover-link"
              type="button"
              @click="openCoverDialog(row.path)"
            >
              {{ $t('decrypt.coverExportPick', { selected: row.covers.length, total: coverTotal(row) }) }}
            </button>
          </template>
          <template v-else>
            <span class="mono">{{ downloadPercent(row) }}%</span>
            <span v-if="row.totalBytes" class="mono">{{ formatSize(row.totalBytes) }}</span>
            <span v-if="row.error" class="err">{{ row.error }}</span>
          </template>
        </div>
      </li>
    </ul>
  </section>

  <CoverExportDialog
    :visible="coverDialogOpen"
    :entries="coverDialogEntries"
    @cancel="closeCoverDialog"
    @confirm="confirmCoverDialog"
  />
</template>

<script setup>
import { computed } from 'vue'
import { attempt, patchSettings, session, toast } from '../state/session.js'
import {
  cancelDownload,
  clearDownloads,
  downloads,
  enqueueTreeDownload,
  revealDownload,
  workbenchDecryptIds,
} from '../state/downloads.js'
import { t } from '../i18n.js'
import { formatSize, statusTone } from '../utils/job-display.js'
import CoverExportDialog from './CoverExportDialog.vue'
import { useDecryptCovers } from '../composables/useDecryptCovers.js'

const props = defineProps({
  /** The decryption password, shared with the text converter above this panel. */
  password: { type: String, default: '' },
})

const emit = defineEmits(['update:password'])

const password = computed({
  get: () => props.password,
  set: (value) => emit('update:password', value),
})

const outputDir = computed(() => session.settings?.decrypt?.outputDir || '')

const {
  pending,
  accept,
  forget,
  toggleCover,
  coverTotal,
  dialogOpen: coverDialogOpen,
  dialogEntries: coverDialogEntries,
  openDialog: openCoverDialog,
  closeDialog: closeCoverDialog,
  confirmDialog: confirmCoverDialog,
} = useDecryptCovers(password)

/**
 * The panel's rows: the ones still waiting for a folder or a password, then the
 * queue's own rows for the ids this panel queued.
 */
const rows = computed(() => [
  ...pending.map((item) => ({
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
const finishedCount = computed(
  () => rows.value.filter((row) => !row.pending && ['done', 'failed', 'cancelled'].includes(row.status)).length,
)

/**
 * Forget the finished rows.
 *
 * The panel owns its ids, so it drops them first; the shared queue then clears
 * its own finished entries, which is what the transfers page shows as well.
 */
async function clearFinishedRows() {
  for (const row of rows.value) {
    if (!row.pending && ['done', 'failed', 'cancelled'].includes(row.status)) {
      workbenchDecryptIds.delete(row.id)
    }
  }
  await attempt(() => clearDownloads())
}

async function pickOutput() {
  const res = await window.ske.dialog.pickDirectory()
  if (!res?.ok || !res.path) return
  await attempt(() => patchSettings({ decrypt: { outputDir: res.path } }))
}

/**
 * Start the waiting containers.
 *
 * This is the only point that needs both the folder and the password, so it is
 * also the only place they are checked — picking files never asks for them.
 */
async function startPendingNow() {
  if (!pending.length) return
  if (!outputDir.value) {
    toast(t('decrypt.needOutputDir'), 'error')
    return
  }
  if (!password.value) {
    toast(t('decrypt.needPassword'), 'error')
    return
  }
  await startPending()
}

async function startPending() {
  const destDir = outputDir.value
  if (!destDir || !password.value || !pending.length) return

  const batch = pending.splice(0)
  for (const item of batch) {
    try {
      // One path per row can be a container or a folder: main decides which,
      // and for a folder it also restores the (encrypted) folder names.
      const result = await enqueueTreeDownload({
        path: item.path,
        destDir,
        password: password.value,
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
  if (res?.ok && res.paths?.length) accept(res.paths)
}

/** Pick a whole folder: its name and every container inside are decrypted too. */
async function pickFolder() {
  const res = await window.ske.dialog.pickDirectory()
  if (res?.ok && res.path) accept([res.path])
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
  accept(paths)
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

function statusLabel(row) {
  switch (row.status) {
    case 'queued':
      return t('common.statusQueued')
    case 'running':
      return t('decrypt.running')
    case 'done':
      return t('common.statusDone')
    case 'cancelled':
      return t('common.statusCancelled')
    default:
      return t('common.statusFailed')
  }
}

async function cancelRow(row) {
  await attempt(() => cancelDownload(row.id))
}

async function revealRow(row) {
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

.job-meta {
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 11px;
  color: var(--muted);
}

.job-meta .err {
  color: var(--danger);
}
</style>
