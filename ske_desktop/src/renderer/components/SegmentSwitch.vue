<!--
  The page-wide switch: one page, two views.

  Three screens now put their first question in this shape (cloud/local configs,
  encrypt/decrypt, and any future pair), and each copy was the same markup plus
  the same forty lines of CSS. The labels are passed in already translated, so
  each page keeps its own wording without this component knowing any keys.

  The selected side is a pill that slides rather than a repainted background: the
  switch is the page's first decision, and a mark that travels says "the other
  side of the same page" more clearly than a colour change does.
-->
<template>
  <div class="switch" :style="{ '--count': options.length, '--index': index }">
    <span class="thumb" aria-hidden="true" />
    <button
      v-for="option in options"
      :key="option.value"
      type="button"
      :aria-pressed="modelValue === option.value"
      :class="{ on: modelValue === option.value }"
      @click="emit('update:modelValue', option.value)"
    >
      {{ option.label }}
    </button>
  </div>
</template>

<script setup>
import { computed } from 'vue'

const props = defineProps({
  modelValue: { type: String, required: true },
  /** `[{ value, label }]`; `label` is the translated text the button shows. */
  options: { type: Array, required: true },
})

const emit = defineEmits(['update:modelValue'])

/** Which button the pill sits under; a value that matches nothing pins it left. */
const index = computed(() =>
  Math.max(0, props.options.findIndex((option) => option.value === props.modelValue)),
)
</script>

<style scoped>
/* A segmented control, not two links: it says "one page, two views". It takes
   the whole first row because picking a side is the page's first question. */
.switch {
  position: relative;
  display: flex;
  gap: 2px;
  width: 100%;
  padding: 3px;
  margin-bottom: 18px;
  background: var(--panel-hover);
  border: 1px solid var(--line-soft);
  border-radius: 10px;
}

/*
 * The moving mark. One button wide: the row's inner width, divided by the option
 * count, minus the gaps. Translating it by its own width plus one gap lands it
 * exactly over the next button, whatever the row's real width turns out to be.
 */
.thumb {
  position: absolute;
  top: 3px;
  bottom: 3px;
  left: 3px;
  width: calc((100% - 6px - (var(--count) - 1) * 2px) / var(--count));
  border-radius: 8px;
  background: color-mix(in srgb, var(--accent) 16%, var(--panel));
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.16);
  transform: translateX(calc(var(--index) * (100% + 2px)));
  transition: transform 0.26s cubic-bezier(0.22, 0.61, 0.36, 1);
  pointer-events: none;
}

.switch button {
  position: relative;
  z-index: 1;
  flex: 1;
  padding: 7px 18px;
  border: 0;
  border-radius: 8px;
  font-size: 12.5px;
  color: var(--muted);
  background: transparent;
  cursor: pointer;
  transition: color 0.18s ease;
}

.switch button:hover {
  color: var(--text);
}

/* Only the text changes colour: the pill behind it already marks the side. */
.switch button.on {
  color: var(--accent-strong);
  font-weight: 600;
}

@media (prefers-reduced-motion: reduce) {
  .thumb {
    transition: none;
  }
}
</style>
