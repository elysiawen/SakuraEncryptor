/**
 * How a workbench queue row shows numbers and states.
 *
 * The two halves of the workbench (encrypt and decrypt) render their rows the
 * same way, so the two small formatters live here instead of being copied into
 * both panels. Anything page-specific — labels, progress text, which counter to
 * show — stays in the panel that owns it.
 */

/** Human-readable byte size, for rows that have no progress yet. */
export function formatSize(bytes) {
  if (!bytes) return ''
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value < 10 && unit > 0 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

/** Badge tone for a settled row: success, failure, or the neutral default. */
export function statusTone(status) {
  if (status === 'done') return 'ok'
  if (status === 'failed') return 'warn'
  return ''
}
