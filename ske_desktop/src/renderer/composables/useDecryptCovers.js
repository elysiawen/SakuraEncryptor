/**
 * Cover choices for the containers waiting to be decrypted.
 *
 * A picked container is not queued yet: the user may still be filling in the
 * folder or the password. While it waits, the panel has to know two things about
 * it — whether it carries a preview, and what its real name is. Names are
 * encrypted, so the second answer changes with the password, and both come from
 * the same header scan.
 *
 * The list itself lives in `state/downloads.js`, not here: choosing files is not
 * blocked by an incomplete form, and those choices must survive navigation. This
 * composable is only the behaviour around that list.
 */
import { onMounted, onUnmounted, ref, watch } from 'vue'
import { scanContainerCovers, workbenchDecryptPending } from '../state/downloads.js'

/** Typing pause before re-reading names: each refresh reads every picked file. */
const REFRESH_DELAY_MS = 400

/**
 * @param {import('vue').Ref<string>} password  the panel's decryption password
 */
export function useDecryptCovers(password) {
  const pending = workbenchDecryptPending

  /** The per-file window for one waiting row. */
  const dialogOpen = ref(false)
  const dialogEntries = ref([])
  const dialogTarget = ref('')

  let timer = null

  /** Take picked paths into the waiting list; running them is a separate click. */
  async function accept(paths) {
    for (const srcPath of paths) {
      pending.push({
        key: `decrypt-${Date.now()}-${pending.length}`,
        path: srcPath,
        name: srcPath.split(/[\\/]/).pop(),
        hasCover: false,
        coverEntries: [],
        covers: [],
        coversTouched: false,
      })
    }
    await refresh()
  }

  /** Drop a waiting row the user no longer wants. */
  function forget(key) {
    const index = pending.findIndex((item) => item.key === key)
    if (index >= 0) pending.splice(index, 1)
  }

  /**
   * Re-read the waiting paths: which containers they hold, which carry a preview,
   * and — once a password is typed — their real names.
   *
   * Runs again when the password changes, because names are encrypted: without
   * one the list can only show the tokens.
   */
  async function refresh() {
    if (!pending.length) return

    const entries = await scanContainerCovers(
      pending.map((item) => item.path),
      password.value,
    ).catch(() => [])

    for (const item of pending) {
      const self = entries.find((entry) => entry.path === item.path)
      item.coverEntries = self ? [self] : entries.filter((entry) => isUnder(entry.path, item.path))
      item.hasCover = !!self?.hasCover
      // Keep what the user picked; the first sight of a container exports its cover.
      const chosen = new Set(item.covers)
      item.covers = item.coverEntries
        .filter((entry) => entry.hasCover && (!item.coversTouched || chosen.has(entry.path)))
        .map((entry) => entry.path)
    }
  }

  /** Flip the row-level cover toggle for a single waiting container. */
  function toggleCover(rowPath) {
    const item = pending.find((entry) => entry.path === rowPath)
    if (!item) return
    item.coversTouched = true
    item.covers = item.covers.length
      ? []
      : item.coverEntries.filter((entry) => entry.hasCover).map((entry) => entry.path)
  }

  /** How many containers in this row carry a preview, for its button. */
  function coverTotal(row) {
    return (row.coverEntries || []).filter((entry) => entry.hasCover).length
  }

  function openDialog(rowPath) {
    const item = pending.find((entry) => entry.path === rowPath)
    if (!item || !item.coverEntries.length) return
    dialogTarget.value = item.key
    dialogEntries.value = item.coverEntries
    dialogOpen.value = true
  }

  function closeDialog() {
    dialogOpen.value = false
  }

  function confirmDialog(coverPaths) {
    dialogOpen.value = false
    const item = pending.find((entry) => entry.key === dialogTarget.value)
    if (!item) return
    item.coversTouched = true
    item.covers = coverPaths
  }

  // Names decrypt only with the password, so the rows refresh when it is typed —
  // once typing pauses, not per keystroke: each refresh reads every picked file.
  watch(password, () => {
    clearTimeout(timer)
    timer = setTimeout(refresh, REFRESH_DELAY_MS)
  })

  // The text converter can type the password while this panel is unmounted, so
  // the names may have moved on since the list was last read.
  onMounted(refresh)

  onUnmounted(() => clearTimeout(timer))

  return {
    pending,
    accept,
    forget,
    toggleCover,
    coverTotal,
    dialogOpen,
    dialogEntries,
    openDialog,
    closeDialog,
    confirmDialog,
  }
}

/** True when childPath sits inside parentPath. */
function isUnder(childPath, parentPath) {
  const separator = parentPath.includes('\\') ? '\\' : '/'
  const base = parentPath.endsWith(separator) ? parentPath : parentPath + separator
  return childPath.startsWith(base)
}
