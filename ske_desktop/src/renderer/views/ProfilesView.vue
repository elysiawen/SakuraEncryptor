<template>
  <div class="page">
    <!-- Cloud and local configs are the same idea on two sides, so they share
         one page instead of two nearly identical ones. -->
    <SegmentSwitch v-model="mode" :options="modeOptions" />

    <div class="page-head">
      <div>
        <h2>{{ mode === 'cloud' ? $t('profiles.title') : $t('profiles.localTitle') }}</h2>
        <p>{{ mode === 'cloud' ? $t('profiles.subtitle') : $t('profiles.localSubtitle') }}</p>
      </div>
      <button v-if="mode === 'cloud'" class="primary" type="button" @click="openNew">
        {{ $t('profiles.new') }}
      </button>
      <button v-else class="primary" type="button" @click="openNewLocal">
        {{ $t('profiles.localNew') }}
      </button>
    </div>

    <template v-if="mode === 'cloud'">
      <EmptyState
        v-if="!session.profiles.length"
        icon="☁"
        :title="$t('profiles.emptyTitle')"
        :description="$t('profiles.emptyDesc')"
        :action-text="$t('profiles.emptyAction')"
        @action="openNew"
      />

      <div v-else class="list">
        <article
          v-for="profile in session.profiles"
          :key="profile.id"
          class="item"
          :class="{ active: profile.id === session.activeId }"
        >
          <div class="head">
            <div class="title">
              <span class="mark" aria-hidden="true">☁</span>
              <strong>{{ profile.name }}</strong>
              <span v-if="profile.id === session.activeId" class="badge ok">{{ $t('profiles.current') }}</span>
              <span v-if="profile.insecure" class="badge warn" :title="$t('profiles.insecureTitle')">
                {{ $t('profiles.insecureBadge') }}
              </span>
            </div>
            <div class="server mono" :title="profile.server">{{ profile.server }}</div>
          </div>

          <!-- Facts as pills rather than one run-on sentence: which secrets are
               stored is the thing worth scanning for, so each gets its own mark. -->
          <div class="facts">
            <span class="fact">
              <span class="k">{{ $t('profiles.server') }}</span>
              <span class="v">{{ profile.provider === 'openlist' ? 'OpenList' : 'AList' }}</span>
            </span>
            <span class="fact">
              <span class="k">{{ $t('profiles.user') }}</span>
              <span class="v">{{ profile.username || $t('profiles.notFilled') }}</span>
            </span>
            <span class="fact" :class="{ on: profile.hasPassword }">
              <i class="dot" aria-hidden="true" />
              {{ profile.hasPassword ? $t('profiles.loginSaved') : $t('profiles.loginUnsaved') }}
            </span>
            <span class="fact" :class="{ on: profile.hasSkePassword }">
              <i class="dot" aria-hidden="true" />
              {{ profile.hasSkePassword ? $t('profiles.keySaved') : $t('profiles.keyUnsaved') }}
            </span>
            <span v-if="profile.basePath" class="fact mono">
              <span class="k">{{ $t('profiles.rootDir') }}</span>
              <span class="v">{{ profile.basePath }}</span>
            </span>
          </div>

          <div class="actions">
            <button
              class="primary sm"
              type="button"
              :disabled="profile.id === session.activeId"
              @click="use(profile)"
            >
              {{ profile.id === session.activeId ? $t('profiles.inUse') : $t('profiles.switchTo') }}
            </button>
            <button class="ghost sm" type="button" @click="openEdit(profile)">
              {{ $t('profiles.edit') }}
            </button>
            <button class="danger sm" type="button" @click="remove(profile)">
              {{ $t('profiles.delete') }}
            </button>
          </div>
        </article>
      </div>
    </template>

    <template v-else>
      <EmptyState
        v-if="!local.libraries.length"
        icon="📁"
        :title="$t('profiles.localEmptyTitle')"
        :description="$t('profiles.localEmptyDesc')"
        :action-text="$t('profiles.localEmptyAction')"
        @action="openNewLocal"
      />

      <div v-else class="list">
        <article
          v-for="library in local.libraries"
          :key="library.id"
          class="item"
          :class="{ active: library.id === local.activeId }"
        >
          <div class="head">
            <div class="title">
              <span class="mark" aria-hidden="true">📁</span>
              <strong>{{ library.name }}</strong>
              <span v-if="library.id === local.activeId" class="badge ok">
                {{ $t('profiles.current') }}
              </span>
              <span v-if="library.insecure" class="badge warn" :title="$t('profiles.insecureTitle')">
                {{ $t('profiles.insecureBadge') }}
              </span>
            </div>
            <div class="server mono" :title="library.root">{{ library.root }}</div>
          </div>

          <div class="facts">
            <span class="fact" :class="{ on: library.hasPassword }">
              <i class="dot" aria-hidden="true" />
              {{ library.hasPassword ? $t('profiles.localPasswordSaved') : $t('profiles.localPasswordUnsaved') }}
            </span>
          </div>

          <div class="actions">
            <button
              class="primary sm"
              type="button"
              :disabled="library.id === local.activeId"
              @click="useLocal(library)"
            >
              {{ library.id === local.activeId ? $t('profiles.inUse') : $t('profiles.switchTo') }}
            </button>
            <button class="ghost sm" type="button" @click="openEditLocal(library)">
              {{ $t('profiles.edit') }}
            </button>
            <button class="danger sm" type="button" @click="removeLocal(library)">
              {{ $t('profiles.delete') }}
            </button>
          </div>
        </article>
      </div>
    </template>

    <ProfileDialog
      :visible="dialogVisible"
      :profile="editing"
      @close="dialogVisible = false"
      @saved="onSaved"
    />

    <LocalProfileDialog
      :visible="localDialogVisible"
      :library="editingLocal"
      @close="localDialogVisible = false"
      @saved="onLocalSaved"
    />

    <ConfirmDialog
      :visible="removal.show"
      :title="$t('profiles.removeTitle')"
      :description="removalDescription"
      :busy="removal.busy"
      :error="removal.error"
      @cancel="removal.show = false"
      @confirm="confirmRemove"
    />

    <ConfirmDialog
      :visible="localRemoval.show"
      :title="$t('profiles.localRemoveTitle')"
      :description="localRemovalDescription"
      :busy="localRemoval.busy"
      :error="localRemoval.error"
      @cancel="localRemoval.show = false"
      @confirm="confirmRemoveLocal"
    />
  </div>
</template>

<script setup>
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import ConfirmDialog from '../components/ConfirmDialog.vue'
import EmptyState from '../components/EmptyState.vue'
import LocalProfileDialog from '../components/LocalProfileDialog.vue'
import ProfileDialog from '../components/ProfileDialog.vue'
import SegmentSwitch from '../components/SegmentSwitch.vue'
import { cloud, ensureConnected } from '../state/cloud.js'
import { local, refreshLocalStatus, removeLocalLibrary, selectLocalLibrary } from '../state/local.js'
import { activateProfile, attempt, removeProfile, session, toast } from '../state/session.js'
import { t } from '../i18n.js'

const route = useRoute()

/** Which side of the page is showing: cloud profiles or local folders. */
const mode = ref(route.query.tab === 'local' ? 'local' : 'cloud')

/** The switch above the page head: the two kinds of config share one page. */
const modeOptions = computed(() => [
  { value: 'cloud', label: t('profiles.tabCloud') },
  { value: 'local', label: t('profiles.tabLocal') },
])

// The local library links here with ?tab=local, and that has to work even when
// this page is already mounted.
watch(
  () => route.query.tab,
  (tab) => {
    if (route.name !== 'profiles') return
    mode.value = tab === 'local' ? 'local' : 'cloud'
  },
)

const dialogVisible = ref(false)
const editing = ref(null)
const removal = reactive({ show: false, profile: null, busy: false, error: '' })

const localDialogVisible = ref(false)
const editingLocal = ref(null)
const localRemoval = reactive({ show: false, library: null, busy: false, error: '' })

onMounted(refreshLocalStatus)

function openNew() {
  editing.value = null
  dialogVisible.value = true
}

function openEdit(profile) {
  editing.value = profile
  dialogVisible.value = true
}

/**
 * Closing the dialog is the whole job for a new profile; editing the one in use
 * also has to drop the open cloud session. Server, account, root folder and
 * passwords are all baked into that session at login, so without a reconnect
 * the old listing keeps showing until the app restarts.
 */
async function onSaved({ secrets = false } = {}) {
  dialogVisible.value = false
  // `editing` still points at the pre-save row: `saveProfile` replaced the
  // array, so this object keeps the values the session was opened with.
  const before = editing.value
  toast(before ? t('profiles.savedUpdated') : t('profiles.savedCreated'), 'ok')
  if (!before) return

  const after = session.profiles.find((profile) => profile.id === before.id)
  if (!after || after.id !== session.activeId) return

  const changed =
    secrets ||
    after.provider !== before.provider ||
    after.server !== before.server ||
    after.username !== before.username ||
    (after.basePath || '') !== (before.basePath || '')
  if (!changed || !cloud.connected) return

  const ok = await ensureConnected({ force: true })
  if (ok) toast(t('profiles.reloaded'), 'ok')
  else toast(cloud.error || t('errors.connectFailed'), 'error')
}

function use(profile) {
  attempt(() => activateProfile(profile.id), { success: t('profiles.switched', { name: profile.name }) })
}

const removalDescription = computed(() => {
  const name = removal.profile?.name || ''
  return t('profiles.removeDesc', { name })
})

function remove(profile) {
  removal.profile = profile
  removal.error = ''
  removal.show = true
}

/**
 * The app's own confirmation, not `window.confirm`: the system box is drawn by
 * Chromium in the OS style and breaks every other dialog's look. Errors land
 * inside the dialog so a failed delete does not vanish behind it.
 */
async function confirmRemove() {
  const profile = removal.profile
  if (!profile) return

  removal.busy = true
  removal.error = ''
  try {
    await removeProfile(profile.id)
    removal.show = false
    toast(t('profiles.removed'), 'ok')
  } catch (err) {
    removal.error = err.message
  } finally {
    removal.busy = false
  }
}

// ── Local configs ──
function openNewLocal() {
  editingLocal.value = null
  localDialogVisible.value = true
}

function openEditLocal(library) {
  editingLocal.value = library
  localDialogVisible.value = true
}

function onLocalSaved() {
  localDialogVisible.value = false
  toast(
    editingLocal.value ? t('profiles.localSavedUpdated') : t('profiles.localSavedCreated'),
    'ok',
  )
}

async function useLocal(library) {
  try {
    await selectLocalLibrary(library.id)
    toast(t('profiles.localSwitched', { name: library.name }), 'ok')
  } catch (err) {
    toast(err.message, 'error')
  }
}

const localRemovalDescription = computed(() => {
  const name = localRemoval.library?.name || ''
  return t('profiles.localRemoveDesc', { name })
})

function removeLocal(library) {
  localRemoval.library = library
  localRemoval.error = ''
  localRemoval.show = true
}

async function confirmRemoveLocal() {
  const library = localRemoval.library
  if (!library) return

  localRemoval.busy = true
  localRemoval.error = ''
  try {
    await removeLocalLibrary(library.id)
    localRemoval.show = false
    toast(t('profiles.localRemoved'), 'ok')
  } catch (err) {
    localRemoval.error = err.message
  } finally {
    localRemoval.busy = false
  }
}
</script>

<style scoped>
.list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.item {
  position: relative;
  padding: 16px 18px;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  transition:
    border-color 0.15s ease,
    box-shadow 0.15s ease,
    background 0.15s ease;
}

.item:hover {
  border-color: color-mix(in srgb, var(--accent) 34%, var(--line));
}

/* The live config: a tinted rail and a wash that fades out to the right, so a
   list of five is readable without reading the badge. */
.item.active {
  border-color: color-mix(in srgb, var(--accent) 52%, transparent);
  background:
    linear-gradient(90deg, color-mix(in srgb, var(--accent) 10%, transparent), transparent 46%),
    var(--panel);
}

.item.active::before {
  content: '';
  position: absolute;
  inset: 12px auto 12px 0;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: var(--accent);
}

.head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
}

.title {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.mark {
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  width: 26px;
  height: 26px;
  border-radius: 8px;
  font-size: 13px;
  color: var(--accent-strong);
  background: var(--accent-soft);
}

.title strong {
  font-size: 14px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.server {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 46%;
  padding: 3px 9px;
  font-size: 11px;
  color: var(--muted);
  background: color-mix(in srgb, var(--panel-hover) 55%, transparent);
  border: 1px solid var(--line-soft);
  border-radius: 999px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.facts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 12px;
}

.fact {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 3px 9px;
  font-size: 11.5px;
  color: var(--text-dim);
  background: color-mix(in srgb, var(--panel-hover) 45%, transparent);
  border: 1px solid var(--line-soft);
  border-radius: 999px;
}

.fact .k {
  flex: 0 0 auto;
  color: var(--muted);
}

.fact .v {
  max-width: 260px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* A stored secret is the reassuring state, so it gets the only colour here. */
.dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--muted-strong);
}

.fact.on .dot {
  background: var(--ok);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--ok) 22%, transparent);
}

.actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid var(--line-soft);
}

/* Destructive action parked at the far end, away from the one that switches. */
.actions .danger {
  margin-left: auto;
}

/* Same compact button the other list views use; `.sm` is per-view, not global. */
.sm {
  padding: 5px 10px;
  font-size: 12px;
}
</style>
