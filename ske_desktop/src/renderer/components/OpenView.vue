<!--
  The window a `.ske` from the OS opens in.

  The name on disk is a token, so nothing can be shown before the password
  decrypts it. Once it does, the window reports what the container holds and
  waits: only video, images and audio can be played, everything else can just be
  decrypted to a folder the user picks.

  It is the app's only window without the shell behind it, so it borrows the
  dialog language instead: one column, one decision at a time.
-->
<template>
  <div class="open-shell">
    <!-- Frameless: this slim bar is the title bar. The player draws its own. -->
    <header v-if="!stagePayload" class="bar">
      <span class="title" :title="heading">{{ heading }}</span>
      <button class="close" type="button" :title="$t('titleBar.close')" @click="closeWindow">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">
          <path d="M7 7l10 10M17 7L7 17" />
        </svg>
      </button>
    </header>

    <StageView v-if="stagePayload" :payload="stagePayload" />

    <!-- Audio needs no canvas: a plain element in the same card as the details. -->
    <div v-else-if="audioUrl" class="pane">
      <span class="tile tone-audio">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
          <path d="M9 17V6.4l9-1.9v10.1" />
          <circle cx="6.6" cy="17.6" r="2.4" />
          <circle cx="15.6" cy="15.2" r="2.4" />
        </svg>
      </span>
      <p class="fname" :title="name">{{ name }}</p>
      <audio :src="audioUrl" controls autoplay />
    </div>

    <!-- What the file is, before anything opens on its own. -->
    <div v-else-if="info" class="pane">
      <div class="file">
        <span class="tile" :class="`tone-${info.kind}`">
          <svg v-if="info.kind === 'video'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round">
            <rect x="3" y="5.5" width="18" height="13" rx="2.4" />
            <path d="M10.4 9.6l4.6 2.6-4.6 2.6z" fill="currentColor" stroke="none" />
          </svg>
          <svg v-else-if="info.kind === 'audio'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
            <path d="M9 17V6.4l9-1.9v10.1" />
            <circle cx="6.6" cy="17.6" r="2.4" />
            <circle cx="15.6" cy="15.2" r="2.4" />
          </svg>
          <svg v-else-if="info.kind === 'image'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round">
            <rect x="3" y="5" width="18" height="14" rx="2.4" />
            <circle cx="8.6" cy="10" r="1.5" />
            <path d="M4 17l4.6-4.2 3.4 3 3-2.6L20 17" />
          </svg>
          <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round">
            <path d="M6.5 3.5h7L18.5 8v11.5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1z" />
            <path d="M13 3.6V8.4h4.6" />
          </svg>
        </span>

        <div class="meta">
          <p class="fname" :title="info.name">{{ info.name }}</p>
          <div class="chips">
            <span class="chip">{{ typeLabel }}</span>
            <span class="chip mono">{{ formatSize(info.size) }}</span>
          </div>
        </div>
      </div>

      <div class="foot">
        <div v-if="status || error" class="note">
          <div v-if="progress !== null" class="track" aria-hidden="true">
            <span :style="{ width: `${progress}%` }" />
          </div>
          <p v-if="error" class="error">{{ error }}</p>
          <p v-else class="status">{{ status }}</p>
        </div>

        <div class="actions">
          <button
            v-if="playable"
            class="primary"
            type="button"
            :disabled="busy"
            @click="openMedia"
          >
            {{ $t('local.openAction') }}
          </button>
          <button v-if="decrypted" class="ghost" type="button" @click="revealOutput">
            {{ $t('local.revealOutput') }}
          </button>
          <button v-else class="ghost" type="button" :disabled="decrypting" @click="decryptFile">
            {{ $t('local.decryptAction') }}
          </button>
        </div>
      </div>
    </div>

    <form v-else class="pane gate" @submit.prevent="unlock">
      <span class="tile tone-lock">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round">
          <rect x="5" y="10.5" width="14" height="9.5" rx="2.2" />
          <path d="M8.4 10.5V8a3.6 3.6 0 0 1 7.2 0v2.5" />
          <circle cx="12" cy="15.4" r="1.1" fill="currentColor" stroke="none" />
        </svg>
      </span>
      <h1>{{ $t('local.openFileTitle') }}</h1>
      <p class="hint">{{ $t('local.openFileDesc') }}</p>

      <input
        ref="field"
        v-model="password"
        type="password"
        autocomplete="off"
        :placeholder="$t('local.passwordPlaceholder')"
        :disabled="busy"
      />
      <p v-if="error" class="error centre">{{ error }}</p>

      <button class="primary wide" type="submit" :disabled="busy || !password">
        {{ busy ? $t('local.verifying') : $t('local.unlock') }}
      </button>
    </form>
  </div>
</template>

<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue'
import StageView from './StageView.vue'
import { formatSize } from '../state/local.js'
import { t } from '../i18n.js'

/** Only media can be played; a container of anything else is decrypt-only. */
const PLAYABLE = new Set(['video', 'audio', 'image'])
const TYPE_KEYS = {
  video: 'local.typeVideo',
  audio: 'local.typeAudio',
  image: 'local.typeImage',
}

const field = ref(null)
const password = ref('')
const busy = ref(false)
const error = ref('')

/** Facts about the file, and the payload a player would take. */
const info = ref(null)
const payload = ref(null)

const stagePayload = ref(null)
const audioUrl = ref('')
const name = ref('')

const saving = ref(false)
const status = ref('')
const downloadId = ref('')
/** A finished decrypt replaces its button with "show the folder". */
const decrypted = ref(false)
/** 0–100 while a decrypt runs, `null` when there is nothing to draw. */
const progress = ref(null)

const heading = computed(() => name.value || t('local.openFileTitle'))
const playable = computed(() => PLAYABLE.has(info.value?.kind))
const typeLabel = computed(() => {
  const key = TYPE_KEYS[info.value?.kind]
  if (key) return t(key)
  return t('local.typeOther')
})

/** Picking a folder and the decrypt itself are one operation for the button. */
const decrypting = computed(
  () => saving.value || (!!downloadId.value && !decrypted.value && progress.value !== null),
)

/** Progress of the decrypt this window queued, reported from the main process. */
let offDownloads = null

onMounted(() => {
  field.value?.focus()
  offDownloads = window.ske?.downloads?.onUpdate?.(onDownloads) ?? null
})

onUnmounted(() => offDownloads?.())

function onDownloads(rows) {
  if (!downloadId.value) return
  const row = rows.find((item) => item.id === downloadId.value)
  if (!row) return

  if (row.status === 'done') {
    decrypted.value = true
    progress.value = 100
    status.value = t('local.decryptedTo', { path: row.outPath || row.destDir })
  } else if (row.status === 'failed') {
    decrypted.value = false
    progress.value = null
    status.value = ''
    error.value = row.error || t('errors.decryptFileFailed')
  } else if (row.status === 'cancelled') {
    decrypted.value = false
    progress.value = null
    status.value = ''
  } else if (row.status === 'running' && row.totalBytes) {
    progress.value = Math.min(99, Math.floor((row.doneBytes / row.totalBytes) * 100))
    status.value = t('local.decrypting', { percent: progress.value })
  }
}

/**
 * The main process does the resolving: it is the only side that knows which
 * file this window was opened for. The answer carries both the facts to show
 * and the payload a player window would have taken.
 */
async function unlock() {
  if (busy.value || !password.value) return
  busy.value = true
  error.value = ''

  try {
    const res = await window.ske.local.openFile(password.value)
    if (!res?.ok || !res.payload) throw new Error(res?.error || t('errors.unlockFailed'))

    info.value = res.info
    payload.value = res.payload
    name.value = res.info?.name || res.payload.item.name || ''
    document.title = `${name.value || t('local.openFileTitle')} — Sakura Encryptor`
    password.value = ''
  } catch (err) {
    error.value = err.message
  } finally {
    busy.value = false
  }
}

async function openMedia() {
  if (!payload.value || busy.value) return
  busy.value = true
  error.value = ''

  try {
    const { item, playlist, index } = payload.value

    // Audio keeps the compact window: the element fits, a player canvas is not
    // involved.
    if (item.kind === 'audio') {
      const stream = await window.ske.local.play({ path: item.path, name: item.name })
      if (!stream?.ok || !stream.url) throw new Error(stream?.error || t('errors.openFailed'))
      audioUrl.value = stream.url
      return
    }

    await window.ske.window.playerSize()
    stagePayload.value = { item, playlist, index }
  } catch (err) {
    error.value = err.message
  } finally {
    busy.value = false
  }
}

/** Decrypt into a folder the user picks, through the same queue the app uses. */
async function decryptFile() {
  if (decrypting.value || !payload.value) return
  saving.value = true
  error.value = ''

  try {
    const picked = await window.ske.dialog.pickDirectory()
    if (!picked?.path) return

    const { item } = payload.value
    const res = await window.ske.downloads.add({
      mode: 'local',
      path: item.path,
      name: item.name,
      destDir: picked.path,
    })
    if (!res?.ok) throw new Error(res?.error || t('errors.enqueueDownloadFailed'))

    downloadId.value = res.download?.id || ''
    decrypted.value = false
    progress.value = 0
    status.value = t('local.decryptQueued')
  } catch (err) {
    error.value = err.message
  } finally {
    saving.value = false
  }
}

/** Reveal the decrypted file in the folder it landed in. */
async function revealOutput() {
  if (!downloadId.value) return
  const res = await window.ske.downloads.reveal(downloadId.value)
  if (!res?.ok) error.value = res?.error || t('errors.openFailed')
}

function closeWindow() {
  window.ske?.window?.close()
}
</script>

<style scoped>
.open-shell {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--bg-elevated);
  color: var(--text);
}

/* ── Window bar ──
   Slim and quiet: it exists so the frameless window can be dragged and closed,
   not to compete with the file name it shows. */
.bar {
  flex: 0 0 36px;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  padding: 0 6px 0 14px;
  border-bottom: 1px solid var(--line-soft);
  -webkit-app-region: drag;
  user-select: none;
}

.title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11.5px;
  color: var(--muted);
}

.close {
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--muted);
  -webkit-app-region: no-drag;
}

.close:hover {
  background: var(--panel-hover);
  color: var(--text);
}

.close svg {
  width: 15px;
  height: 15px;
}

/* ── Content ──
   One centred column, with the decision pinned to the bottom edge: the same
   rhythm as the app's dialogs, which this window stands in for. */
.pane {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 14px;
  padding: 22px 26px 20px;
}

.tile {
  display: grid;
  place-items: center;
  width: 46px;
  height: 46px;
  flex: 0 0 46px;
  border-radius: 13px;
  background: var(--accent-soft);
  color: var(--accent-strong);
}

.tile svg {
  width: 22px;
  height: 22px;
}

/* Kinds are told apart by hue, not by a label alone: the tile is what the eye
   lands on first. */
.tone-video {
  color: var(--accent-strong);
  background: var(--accent-soft);
}

.tone-audio {
  color: #a78bfa;
  background: color-mix(in srgb, #a78bfa 16%, transparent);
}

.tone-image {
  color: #34d399;
  background: color-mix(in srgb, #34d399 16%, transparent);
}

.tone-other {
  color: var(--muted);
  background: color-mix(in srgb, var(--muted) 16%, transparent);
}

.tone-lock {
  color: var(--accent-strong);
  background: var(--accent-soft);
}

/* ── Password gate ── */
.gate {
  justify-content: center;
  text-align: center;
}

.gate h1 {
  margin: 2px 0 0;
  font-size: 15px;
  font-weight: 600;
  letter-spacing: 0.01em;
}

.hint {
  margin: -6px 0 2px;
  max-width: 340px;
  font-size: 12px;
  line-height: 1.7;
  color: var(--muted);
}

.gate input {
  max-width: 320px;
  height: 36px;
  text-align: center;
}

.gate input:focus {
  border-color: var(--accent);
}

.wide {
  max-width: 320px;
  width: 100%;
  height: 36px;
  border-radius: var(--radius-sm);
}

/* ── File card ── */
.file {
  display: flex;
  align-items: center;
  gap: 14px;
  width: 100%;
  padding: 14px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--panel);
}

.meta {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.fname {
  margin: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text);
}

.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.chip {
  padding: 2px 8px;
  border: 1px solid var(--line);
  border-radius: 999px;
  font-size: 11px;
  line-height: 1.6;
  color: var(--muted);
}

/* ── Footer: progress, then the two decisions ── */
.foot {
  margin-top: auto;
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.note {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.track {
  height: 4px;
  border-radius: 999px;
  background: var(--line);
  overflow: hidden;
}

.track span {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--accent);
  transition: width 0.2s ease;
}

.status,
.error {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.status {
  color: var(--muted);
}

.error {
  color: var(--danger);
}

.centre {
  text-align: center;
}

.actions {
  display: flex;
  gap: 10px;
}

.actions button {
  flex: 1;
  height: 36px;
  border-radius: var(--radius-sm);
}

.actions button.primary {
  border-color: transparent;
}

.actions button.ghost {
  border-color: var(--line-strong);
}

/* ── Audio pane ── */
.pane audio {
  width: 100%;
  margin-top: 2px;
}
</style>
