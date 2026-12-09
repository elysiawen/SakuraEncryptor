<!--
  Decide, file by file, what to do with sources that will not stream.

  The row used to offer two job-wide buttons, which cannot express "re-encode
  these three, leave that one alone" — and that distinction matters: a
  fragmented MP4 is fixed by a two-second re-mux, while AC-3 audio needs a real
  re-encode. A single answer forces the user to re-encode everything or nothing.
-->
<template>
  <AppDialog
    :visible="visible"
    :title="t('encrypt.transcodeWindowTitle', { name: job?.name || '' })"
    :description="t('encrypt.transcodeWindowHint', { count: issues.length })"
    :width="680"
    @cancel="close"
  >
    <div class="row bulk">
      <button class="ghost sm" type="button" @click="bulk('transcode')">
        {{ t('encrypt.transcodeAll') }}
      </button>
      <button class="ghost sm" type="button" @click="bulk('encrypt')">
        {{ t('encrypt.transcodeNone') }}
      </button>
      <button class="ghost sm" type="button" @click="bulkFixable">
        {{ t('encrypt.transcodeFixable') }}
      </button>
    </div>

    <ul class="issue-files">
      <li v-for="issue in issues" :key="issue.path" class="issue-file">
        <div class="what">
          <span class="name" :title="issue.path">{{ issue.name }}</span>
          <span class="meta why">{{ streamReason(issue) }}</span>
        </div>
        <!-- A switch, not two buttons: there are only two answers and one of
             them is the default, so the row is "re-encode this one?" rather
             than a choice between two equal options. -->
        <label class="toggle-cell">
          <input
            type="checkbox"
            class="toggle"
            :checked="actionFor(issue) === 'transcode'"
            :aria-label="t('encrypt.streamTranscode')"
            @change="(e) => setAction(issue, e.target.checked ? 'transcode' : 'encrypt')"
          />
          <span class="toggle-word">
            {{ actionFor(issue) === 'transcode'
              ? t('encrypt.streamTranscode')
              : t('encrypt.streamEncryptAnyway') }}
          </span>
        </label>
      </li>
    </ul>

    <template #footer>
      <span class="meta summary">{{ summary }}</span>
      <button class="primary" type="button" @click="close">
        {{ t('common.done') }}
      </button>
    </template>
  </AppDialog>
</template>

<script setup>
import { computed } from 'vue'
import AppDialog from './AppDialog.vue'
import { t } from '../i18n.js'
import { setStreamAction as recordStreamAction } from '../state/jobs.js'
import { toast } from '../state/session.js'

const props = defineProps({
  visible: { type: Boolean, default: false },
  job: { type: Object, default: null },
})

const emit = defineEmits(['cancel', 'changed'])

const issues = computed(() => props.job?.streamIssues || [])

/**
 * What the row currently says about one file.
 *
 * The queue defaults an unanswered file to "encrypt as-is", because the source
 * is already what it is and doing nothing is always a valid answer.
 */
function actionFor(issue) {
  return props.job?.streamActions?.[issue.path] || 'encrypt'
}

const summary = computed(() => {
  const count = issues.value.filter((i) => actionFor(i) === 'transcode').length
  return count
    ? t('encrypt.transcodeSummary', { count })
    : t('encrypt.transcodeSummaryNone')
})

function close() {
  emit('cancel')
}

async function setAction(issue, action) {
  try {
    await recordStreamAction(props.job.id, action, issue.path)
    emit('changed')
  } catch (err) {
    toast(err.message, 'error')
  }
}

async function bulk(action) {
  try {
    await recordStreamAction(props.job.id, action)
    emit('changed')
  } catch (err) {
    toast(err.message, 'error')
  }
}

async function bulkFixable() {
  for (const issue of issues.value) {
    try {
      await recordStreamAction(
        props.job.id,
        issue.fixable ? 'transcode' : 'encrypt',
        issue.path,
      )
    } catch (err) {
      toast(err.message, 'error')
      break
    }
  }
  emit('changed')
}

/** Localized reason, matching the row's wording. */
function streamReason(issue) {
  const container = (issue.container || '').toUpperCase()
  switch (issue.reason) {
    case 'container':
      return t('browse.streamReasonContainer', { container })
    case 'video-codec':
      return t('browse.streamReasonVideo', { video: issue.videoCodec || '—' })
    case 'audio-codec':
      return t('browse.streamReasonAudio', { audio: issue.audioCodec || '—' })
    case 'fragmented':
      return t('browse.streamReasonFragmented')
    case 'keyframes':
      return t('browse.streamReasonKeyframes', { gop: Math.round(issue.gopSec || 0) })
    case 'unreadable':
      return t('browse.streamReasonUnreadable')
    case 'no-video':
      return t('browse.streamReasonNoVideo')
    default:
      return t('browse.streamReasonOther')
  }
}
</script>

<style scoped>
.bulk {
  gap: 6px;
  margin-bottom: 8px;
}

.issue-files {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
  max-height: min(46vh, 380px);
  overflow-y: auto;
}

.issue-file {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 12px;
  padding: 7px 8px;
  border-radius: var(--radius-sm);
}

.issue-file:hover {
  background: var(--panel-hover);
}

.what {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

/* The switch and its word travel together: the word is what makes the state
   readable without interpreting the knob position. */
.toggle-cell {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
}

.toggle-word {
  min-width: 4.5em;
  color: var(--muted);
  font-size: 11px;
  text-align: right;
}

.name {
  overflow: hidden;
  color: var(--text);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.why {
  font-size: 11px;
}

.summary {
  margin-right: auto;
}
</style>
