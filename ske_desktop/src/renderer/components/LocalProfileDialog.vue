<template>
  <AppDialog
    :visible="visible"
    :title="library ? $t('profiles.localDialogTitleEdit') : $t('profiles.localDialogTitleNew')"
    :description="$t('profiles.localDialogDesc')"
    :width="460"
    :busy="busy"
    :error="error"
    @cancel="close"
    @submit="submit"
  >
    <div class="field">
      <label>{{ $t('profiles.nameField') }}</label>
      <input v-model="form.name" :placeholder="$t('profiles.localNamePlaceholder')" autofocus />
    </div>

    <div class="field">
      <label>{{ $t('profiles.localDirField') }}</label>
      <div class="dir-row">
        <input v-model="form.root" spellcheck="false" :placeholder="$t('profiles.localDirPlaceholder')" />
        <button type="button" class="ghost sm" :disabled="busy" @click="pickDir">
          {{ $t('profiles.localBrowse') }}
        </button>
      </div>
    </div>

    <div class="field">
      <label>{{ $t('profiles.localPasswordField') }}</label>
      <input
        v-model="form.password"
        type="password"
        autocomplete="new-password"
        :placeholder="
          library?.hasPassword
            ? $t('profiles.savedKeep')
            : $t('profiles.localPasswordPlaceholder')
        "
      />
      <span class="meta">{{ $t('profiles.passwordHint') }}</span>
    </div>

    <label class="dlg-check">
      <input v-model="form.remember" type="checkbox" />
      <span>{{ $t('local.rememberPassword') }}</span>
    </label>

    <template #footer>
      <button type="button" class="ghost" :disabled="busy" @click="close">
        {{ $t('common.cancel') }}
      </button>
      <button type="submit" class="primary" :disabled="busy">
        {{ busy ? $t('profiles.saving') : $t('profiles.save') }}
      </button>
    </template>
  </AppDialog>
</template>

<script setup>
import { reactive, ref, watch } from 'vue'
import AppDialog from './AppDialog.vue'
import { saveLocalLibrary } from '../state/local.js'
import { t } from '../i18n.js'

const props = defineProps({
  visible: { type: Boolean, default: false },
  library: { type: Object, default: null },
})

const emit = defineEmits(['close', 'saved'])

const busy = ref(false)
const error = ref('')

const form = reactive({
  name: '',
  root: '',
  password: '',
  remember: true,
})

watch(
  () => [props.visible, props.library],
  () => {
    if (!props.visible) return
    error.value = ''
    form.name = props.library?.name || ''
    form.root = props.library?.root || ''
    form.remember = props.library?.remember ?? true
    // Never pre-fill the secret: an empty field already means "keep the stored one".
    form.password = ''
  },
  { immediate: true },
)

function close() {
  if (busy.value) return
  emit('close')
}

async function pickDir() {
  if (busy.value) return
  try {
    const picked = await window.ske.dialog.pickDirectory()
    if (picked?.ok && picked.path) form.root = picked.path
  } catch (err) {
    error.value = err.message
  }
}

async function submit() {
  if (busy.value) return
  error.value = ''
  if (!form.root) {
    error.value = t('profiles.localDirRequired')
    return
  }
  // A config without a password would be a folder nobody can open.
  if (!props.library && !form.password) {
    error.value = t('profiles.localPasswordRequired')
    return
  }

  busy.value = true
  try {
    await saveLocalLibrary({
      id: props.library?.id,
      name: form.name,
      root: form.root,
      password: form.password,
      remember: form.remember,
    })
    emit('saved')
  } catch (err) {
    error.value = err.message
  } finally {
    busy.value = false
  }
}
</script>

<style scoped>
.dir-row {
  display: flex;
  gap: 8px;
}

.dir-row input {
  flex: 1;
  min-width: 0;
  cursor: default;
}

.sm {
  padding: 5px 10px;
  font-size: 12px;
  white-space: nowrap;
}
</style>
