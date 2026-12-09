<!--
  "What does this container say about itself?"

  A `.ske` stores three things about the file it holds — name, media type, and
  plaintext size — encrypted, as a fallback for what the file name would
  otherwise carry. A file name can be truncated by a filesystem, rewritten by a
  storage service, or destroyed by a hand rename; the block survives all three.

  The panel keeps two sources strictly apart, because they answer different
  questions and disagreeing is meaningful:

    - **Stored** — what the container says about itself. Needs the password.
    - **Current** — what this client derived from the file as it is now: the
      name on disk, and the plaintext size from the container geometry.

  Showing them in one list made derived values look like stored ones, which is
  the opposite of the point: the interesting case is exactly when they differ.
-->
<template>
  <n-modal
    :show="visible"
    preset="card"
    :title="t('meta.title')"
    :style="{ maxWidth: '560px', width: '92vw' }"
    :bordered="false"
    @update:show="(v) => !v && emit('close')"
  >
    <div v-if="loading" class="meta-state">{{ t('meta.reading') }}</div>

    <n-alert v-else-if="error" type="error" :bordered="false">{{ error }}</n-alert>

    <template v-else>
      <!-- Section 1: what the container itself holds. -->
      <section class="meta-group">
        <h3 class="meta-group-title">{{ t('meta.storedTitle') }}</h3>

        <div v-if="hasStored" class="meta-group-body">
          <dl class="meta-facts">
            <div v-if="stored.name" class="meta-fact">
              <dt>{{ t('meta.storedName') }}</dt>
              <dd class="selectable">{{ stored.name }}</dd>
            </div>
            <div v-if="stored.mime" class="meta-fact">
              <dt>{{ t('meta.storedType') }}</dt>
              <dd class="selectable">{{ stored.mime }}</dd>
            </div>
            <div v-if="storedSize !== null" class="meta-fact">
              <dt>{{ t('meta.storedSize') }}</dt>
              <dd>
                <span class="selectable">{{ formatBytes(storedSize) }}</span>
                <span class="meta-exact mono">({{ storedSize }} B)</span>
              </dd>
            </div>
            <!-- Any key a future writer stored is shown rather than dropped, so
                 a newer container does not look emptier than it is. -->
            <div v-for="(value, key) in extraFields" :key="key" class="meta-fact">
              <dt>{{ key }}</dt>
              <dd class="selectable">{{ value }}</dd>
            </div>
          </dl>
        </div>

        <div v-else class="meta-empty">
          <div class="meta-empty-title">{{ t('meta.absent') }}</div>
          <p class="meta-empty-hint">{{ t('meta.absentHint') }}</p>
        </div>
      </section>

      <!-- Section 2: what this client can see right now. -->
      <section class="meta-group">
        <h3 class="meta-group-title">{{ t('meta.currentTitle') }}</h3>
        <dl class="meta-facts">
          <div class="meta-fact">
            <dt>{{ t('meta.currentName') }}</dt>
            <dd class="selectable">{{ info?.name || '—' }}</dd>
          </div>
          <div class="meta-fact">
            <dt>{{ t('meta.currentSize') }}</dt>
            <dd>
              <span>{{ formatBytes(info?.size) }}</span>
              <span class="meta-exact mono">({{ info?.size ?? 0 }} B)</span>
            </dd>
          </div>
          <div class="meta-fact">
            <dt>{{ t('meta.currentType') }}</dt>
            <dd>{{ info?.mime || '—' }}</dd>
          </div>
        </dl>
      </section>

      <!-- Only shown when the two disagree, which is the case worth acting on:
           a body shorter than the stored length was truncated in transit. -->
      <div v-if="sizeMismatch" class="meta-warn">
        <strong>{{ t('meta.mismatchTitle') }}</strong>
        <p>{{ t('meta.mismatchHint', { stored: storedSize, actual: info?.size ?? 0 }) }}</p>
      </div>
    </template>

    <template #footer>
      <div class="meta-footer">
        <n-button quaternary size="small" @click="emit('close')">
          {{ t('common.close') }}
        </n-button>
      </div>
    </template>
  </n-modal>
</template>

<script setup>
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { NModal, NButton, NAlert } from 'naive-ui'

const props = defineProps({
  visible: { type: Boolean, default: false },
  /** `{ name, size, mime, encrypted, meta }` or null while loading. */
  info: { type: Object, default: null },
  loading: { type: Boolean, default: false },
  error: { type: String, default: '' },
})

const emit = defineEmits(['close'])

const { t } = useI18n()

/** The block as stored, with unknown keys left for `extraFields`. */
const stored = computed(() => {
  const meta = props.info?.meta
  if (!meta) return {}
  const out = {}
  if (typeof meta.name === 'string' && meta.name) out.name = meta.name
  if (typeof meta.mime === 'string' && meta.mime) out.mime = meta.mime
  return out
})

/** Stored plaintext length, or null when the container did not record one. */
const storedSize = computed(() => {
  const raw = props.info?.meta?.size
  // JSON numbers survive as numbers; a writer that stored it as text is still
  // understood, because refusing to parse it would hide a real answer.
  const value = typeof raw === 'string' ? Number(raw) : raw
  return Number.isFinite(value) && value >= 0 ? value : null
})

const hasStored = computed(
  () => Boolean(stored.value.name || stored.value.mime || storedSize.value !== null),
)

/** Keys beyond the three the panel names itself. */
const extraFields = computed(() => {
  const meta = props.info?.meta
  if (!meta) return {}
  const out = {}
  for (const [key, value] of Object.entries(meta)) {
    if (key === 'name' || key === 'mime' || key === 'size') continue
    if (value === null || value === undefined || value === '') continue
    out[key] = String(value)
  }
  return out
})

/**
 * True when the stored length and the length the container geometry implies
 * disagree. A stored size is only comparable when the container recorded one.
 */
const sizeMismatch = computed(() => {
  if (storedSize.value === null) return false
  const actual = props.info?.size
  return typeof actual === 'number' && actual !== storedSize.value
})

function formatBytes(size) {
  if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = size
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  // Bytes are exact; anything larger is a reading, so one decimal is enough.
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`
}
</script>

<style scoped>
.meta-state {
  padding: 18px 0;
  opacity: 0.7;
  font-size: 13px;
}

/* The two sources are separated by a rule and a heading, not by position
   alone: a reader must never have to guess which list a value came from. */
.meta-group + .meta-group {
  margin-top: 18px;
  padding-top: 16px;
  border-top: 1px solid rgba(128, 128, 128, 0.24);
}

.meta-group-title {
  margin: 0 0 10px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  opacity: 0.65;
}

.meta-facts {
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.meta-fact {
  display: flex;
  align-items: baseline;
  gap: 12px;
  padding: 7px 0;
  border-bottom: 1px solid rgba(128, 128, 128, 0.16);
}

.meta-fact:last-child {
  border-bottom: none;
}

.meta-fact dt {
  flex: 0 0 130px;
  font-size: 12px;
  opacity: 0.65;
}

.meta-fact dd {
  flex: 1 1 auto;
  margin: 0;
  font-size: 13px;
  word-break: break-all;
}

.meta-exact {
  margin-left: 6px;
  font-size: 11px;
  opacity: 0.6;
}

.meta-empty {
  padding: 12px 14px;
  border: 1px dashed rgba(128, 128, 128, 0.4);
  border-radius: 10px;
}

.meta-empty-title {
  font-size: 13px;
  font-weight: 600;
}

.meta-empty-hint {
  margin: 6px 0 0;
  font-size: 12px;
  line-height: 1.5;
  opacity: 0.7;
}

.meta-warn {
  margin-top: 16px;
  padding: 10px 12px;
  border: 1px solid #d03050;
  border-radius: 10px;
  font-size: 12px;
  line-height: 1.5;
}

.meta-warn strong {
  display: block;
  margin-bottom: 4px;
  font-size: 12px;
}

.meta-warn p {
  margin: 0;
  opacity: 0.7;
}

.meta-footer {
  display: flex;
  justify-content: flex-end;
}

/* Only the values are worth copying out of this panel. */
.selectable {
  user-select: text;
  cursor: text;
}

.mono {
  font-family: ui-monospace, monospace;
}
</style>
