<!--
  Which previews to write out next to the decrypted files.

  A folder can hold hundreds of containers, and the answer is per file: one
  video's cover is worth keeping, another's is not. Asking in the queue row
  would not fit, so a folder gets this window — the same shape as the encryption
  side's cover window, because it is the same kind of per-file decision.
-->
<template>
  <AppDialog
    :visible="visible"
    :title="t('encrypt.coverExportTitle')"
    :description="t('encrypt.coverExportHint')"
    :width="620"
    @cancel="close"
  >
    <ul class="cover-files">
      <li
        v-for="entry in entries"
        :key="entry.path"
        class="cover-file"
        :class="{ chosen: entry.hasCover && picks[entry.path] }"
      >
        <label class="pick">
          <input
            type="checkbox"
            :checked="entry.hasCover && !!picks[entry.path]"
            :disabled="!entry.hasCover"
            @change="toggle(entry)"
          />
          <span class="name" :title="entry.path">{{ entry.name }}</span>
        </label>
        <span v-if="entry.hasCover" class="badge">{{ t('encrypt.coverExportHas') }}</span>
        <span v-else class="meta">{{ t('encrypt.coverExportNone') }}</span>
      </li>
    </ul>

    <p v-if="!entries.length" class="meta empty">{{ t('encrypt.coverExportEmpty') }}</p>

    <template #footer>
      <button class="ghost" type="button" @click="pickAll(true)">
        {{ t('encrypt.coverExportAll') }}
      </button>
      <button class="ghost" type="button" @click="pickAll(false)">
        {{ t('encrypt.coverExportClear') }}
      </button>
      <button class="primary" type="button" @click="confirm">
        {{ t('encrypt.coverExportConfirm') }}
      </button>
    </template>
  </AppDialog>
</template>

<script setup>
import { reactive, watch } from 'vue'
import AppDialog from './AppDialog.vue'
import { t } from '../i18n.js'

const props = defineProps({
  visible: { type: Boolean, default: false },
  /** `[{ path, name, hasCover }]`, as the scan reports it. */
  entries: { type: Array, default: () => [] },
})

const emit = defineEmits(['cancel', 'confirm'])

/** Chosen paths; a file with a cover is exported unless the user says no. */
const picks = reactive({})

// Reset on every open: the previous batch's answers must not follow the next one.
watch(
  () => [props.visible, props.entries],
  () => {
    for (const key of Object.keys(picks)) delete picks[key]
    for (const entry of props.entries) {
      if (entry.hasCover) picks[entry.path] = true
    }
  },
  { immediate: true },
)

function toggle(entry) {
  if (!entry.hasCover) return
  picks[entry.path] = !picks[entry.path]
}

function pickAll(value) {
  for (const entry of props.entries) {
    if (entry.hasCover) picks[entry.path] = value
  }
}

function close() {
  emit('cancel')
}

function confirm() {
  emit(
    'confirm',
    props.entries.filter((entry) => entry.hasCover && picks[entry.path]).map((entry) => entry.path),
  )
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
  /* The list scrolls, not the dialog: the title and the buttons stay put
     however long the folder is. */
  max-height: min(46vh, 380px);
  overflow-y: auto;
}

.cover-file {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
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

.pick {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  cursor: pointer;
}

/* The global field rule stretches every input to 100% and adds field padding;
   a checkbox needs neither, or it pushes its own label off the row. */
.pick input[type='checkbox'] {
  flex: 0 0 auto;
  width: 14px;
  height: 14px;
  margin: 0;
  padding: 0;
  cursor: pointer;
}

.pick input[type='checkbox']:disabled {
  cursor: default;
  opacity: 0.45;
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
}
</style>
