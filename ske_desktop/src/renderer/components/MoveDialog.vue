<!--
  Picks the folder a selection moves into.

  The listing is the same plaintext view the library shows, because a move must
  happen on stored names — re-encrypting a token in the renderer would produce a
  different token and detach the file from its own history. The main process
  therefore receives folder paths only, never names.
-->
<template>
  <AppDialog
    :visible="visible"
    :title="$t('files.moveTitle')"
    :description="$t('files.moveDesc')"
    :width="480"
    :busy="busy || loading"
    :error="error || loadError"
    @cancel="cancel"
  >
    <div class="row">
      <button
        class="ghost sm"
        type="button"
        :disabled="loading || target.path === '/'"
        @click="load(parentOf(target.path))"
      >
        {{ $t('files.moveUp') }}
      </button>
      <span class="mono path" :title="target.path">
        {{ target.path === '/' ? $t('common.root') : target.path }}
      </span>
    </div>

    <ul class="dirs">
      <li v-if="!loading && !target.directories.length" class="empty">
        {{ $t('files.moveEmpty') }}
      </li>
      <li v-for="dir in target.directories" :key="dir.path">
        <button class="dir" type="button" :disabled="loading || busy" @click="load(dir.path)">
          <span class="glyph">▸</span>
          <span class="name">{{ dir.name }}</span>
        </button>
      </li>
    </ul>

    <p v-if="blockedReason" class="blocked">{{ $t(blockedReason) }}</p>

    <template #footer>
      <button class="ghost" type="button" :disabled="busy" @click="cancel">
        {{ $t('common.cancel') }}
      </button>
      <button
        class="primary"
        type="button"
        :disabled="loading || busy || !!blockedReason"
        @click="emit('move', target.path)"
      >
        {{ $t('files.moveHere') }}
      </button>
    </template>
  </AppDialog>
</template>

<script setup>
import { computed, reactive, ref, watch } from 'vue'
import AppDialog from './AppDialog.vue'
import { parentOf } from '../state/cloud.js'
import { t } from '../i18n.js'

const props = defineProps({
  visible: { type: Boolean, default: false },
  sessionId: { type: String, default: '' },
  /** Entries being moved: `{ path, name, isDir }`, all from one folder. */
  sources: { type: Array, default: () => [] },
  /** The folder the selection came from, so the dialog opens in place. */
  start: { type: String, default: '/' },
  busy: { type: Boolean, default: false },
  error: { type: String, default: '' },
})

const emit = defineEmits(['cancel', 'move'])

const target = reactive({ path: '/', directories: [] })
const loading = ref(false)
const loadError = ref('')

/**
 * Why the current folder cannot be the destination, or `''` when it can.
 *
 * Both checks are the same ones the main process makes before calling
 * `fs/move`: the server would accept a child of the source and leave a tree
 * that no listing can reach, and "move" into the folder it is already in is
 * not a no-op people expect — it is better to say so than to pretend.
 */
const blockedReason = computed(() => {
  if (!props.sources.length) return ''
  if (props.sources.every((src) => parentOf(src.path) === target.path)) {
    return 'files.moveSameFolder'
  }
  const inside = props.sources.some(
    (src) => src.isDir && (target.path === src.path || target.path.startsWith(`${src.path}/`)),
  )
  return inside ? 'files.moveIntoItself' : ''
})

async function load(next) {
  loading.value = true
  loadError.value = ''
  try {
    const res = await window.ske.cloud.list(props.sessionId, next || '/')
    if (res?.ok === false) throw new Error(res.error)
    target.path = res.path || '/'
    // Folders only: the destination is a folder, and listing files here would
    // suggest they can be picked.
    target.directories = (res.entries || [])
      .filter((entry) => entry.isDir)
      .map((entry) => ({ name: entry.name, path: entry.path }))
  } catch (err) {
    // Keep the dialog open on an empty list: the user can go back up or retry
    // without losing the selection.
    target.directories = []
    loadError.value = err?.message || t('errors.operationFailed')
  } finally {
    loading.value = false
  }
}

function cancel() {
  if (props.busy || loading.value) return
  emit('cancel')
}

watch(
  () => [props.visible, props.sessionId, props.start],
  () => {
    if (!props.visible) return
    load(props.start || '/')
  },
  { immediate: true },
)
</script>

<style scoped>
.row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.path {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--muted);
}

.dirs {
  margin: 12px 0 0;
  padding: 0;
  list-style: none;
  max-height: 300px;
  overflow-y: auto;
  border: 1px solid var(--line-soft);
  border-radius: 10px;
}

.dirs li + li {
  border-top: 1px solid var(--line-soft);
}

.dirs .empty {
  padding: 14px;
  font-size: 12px;
  color: var(--muted);
  border-top: 0;
}

.dir {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 9px 12px;
  border: 0;
  background: none;
  font: inherit;
  font-size: 12.5px;
  color: inherit;
  text-align: left;
  cursor: pointer;
}

.dir:hover {
  background: var(--hover, rgba(128, 128, 128, 0.1));
}

.dir .glyph {
  color: var(--muted);
}

.dir .name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.blocked {
  margin: 10px 0 0;
  font-size: 12px;
  color: var(--danger);
}
</style>
