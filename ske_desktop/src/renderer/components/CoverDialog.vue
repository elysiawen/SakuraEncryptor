<!--
  Per-file covers for one folder job.

  This used to be a list inside the queue row, which pushed the row's own
  controls off the bottom of the panel and made the queue grow with the number
  of files. A folder can hold hundreds of videos, so the choice needs a window
  of its own — with a search box, because scrolling three hundred episodes to
  find one is not a way to pick a cover.
-->
<template>
  <AppDialog
    :visible="visible"
    :title="t('encrypt.coverWindowTitle', { name: job?.name || '' })"
    :description="t('encrypt.coverWindowHint')"
    :width="620"
    @cancel="close"
  >
    <div class="field">
      <input
        v-model="search"
        type="search"
        :placeholder="t('encrypt.coverSearch')"
        spellcheck="false"
      />
    </div>

    <ul class="cover-files">
      <li
        v-for="file in filtered"
        :key="file.src"
        class="cover-file"
        :class="{ chosen: file.hasCover }"
      >
        <span class="name" :title="file.src">{{ file.name }}</span>
        <span v-if="file.hasCover" class="badge">{{ t('encrypt.coverBadge') }}</span>
        <span v-else class="meta">{{ t('encrypt.coverAuto') }}</span>
        <button class="ghost tiny" type="button" @click="pick(file)">
          {{ file.hasCover ? t('encrypt.coverChange') : t('encrypt.coverChoose') }}
        </button>
        <button v-if="file.hasCover" class="ghost tiny" type="button" @click="clear(file)">
          {{ t('encrypt.coverClear') }}
        </button>
      </li>
    </ul>

    <p v-if="!filtered.length" class="meta empty">{{ t('encrypt.coverSearchEmpty') }}</p>

    <template #footer>
      <button class="ghost" type="button" @click="clearAll">
        {{ t('encrypt.coverResetAll') }}
      </button>
      <button class="primary" type="button" @click="close">
        {{ t('common.close') }}
      </button>
    </template>
  </AppDialog>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import AppDialog from './AppDialog.vue'
import { t } from '../i18n.js'
import { setJobCover } from '../state/jobs.js'
import { toast } from '../state/session.js'

const props = defineProps({
  visible: { type: Boolean, default: false },
  /** The queue row, as `snapshot()` reports it. */
  job: { type: Object, default: null },
})

const emit = defineEmits(['cancel', 'changed'])

const search = ref('')

// Reset the filter on open: a leftover search from the last row would show an
// empty list and look like the folder had no videos.
watch(
  () => props.visible,
  (open) => {
    if (open) search.value = ''
  },
)

const filtered = computed(() => {
  const files = props.job?.coverables || []
  const needle = search.value.trim().toLowerCase()
  if (!needle) return files
  return files.filter((file) => file.name.toLowerCase().includes(needle))
})

function close() {
  emit('cancel')
}

async function pick(file) {
  const res = await window.ske.dialog.pickCover()
  if (!res?.ok || !res.path) return
  try {
    await setJobCover(props.job.id, res.path, file.src)
    emit('changed')
  } catch (err) {
    toast(err.message, 'error')
  }
}

async function clear(file) {
  try {
    await setJobCover(props.job.id, null, file.src)
    emit('changed')
  } catch (err) {
    toast(err.message, 'error')
  }
}

async function clearAll() {
  for (const file of props.job?.coverables || []) {
    if (!file.hasCover) continue
    try {
      await setJobCover(props.job.id, null, file.src)
    } catch (err) {
      toast(err.message, 'error')
      break
    }
  }
  emit('changed')
}
</script>

<style scoped>
.cover-files {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
  /* The list scrolls, not the dialog: the title, the search box and the
     buttons stay put however long the folder is. */
  max-height: min(46vh, 380px);
  overflow-y: auto;
}

.cover-file {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto auto;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: var(--radius-sm);
}

.cover-file:hover {
  background: var(--panel-hover);
}

.cover-file.chosen {
  background: color-mix(in srgb, var(--accent) 8%, transparent);
}

.name {
  overflow: hidden;
  color: var(--text);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.empty {
  margin: 8px 0 0;
  text-align: center;
}
</style>
