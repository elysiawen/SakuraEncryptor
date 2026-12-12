/**
 * Turning names into paths on disk.
 *
 * Names reach this app from three directions — a storage listing, a container's
 * own encrypted name, and the user's own disk — and only the last one is already
 * sane. These helpers are the only code that decides what a path component may
 * look like, so the rules live in one place.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'

/**
 * One path component that is safe to create inside a chosen folder.
 *
 * A separator or a `..` would rebuild the tree somewhere other than the folder
 * the user picked.
 */
export function safeSegment(value) {
  const name = String(value ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .trim()
  return !name || name === '.' || name === '..' ? '_' : name
}

/** Pick a free name: `movie.mp4`, `movie (2).mp4`, … */
export async function uniquePath(dir, name) {
  const { name: base, ext } = path.parse(name)
  let candidate = path.join(dir, name)
  let counter = 1

  for (;;) {
    try {
      await fsp.access(candidate)
    } catch {
      return candidate
    }
    counter += 1
    candidate = path.join(dir, `${base} (${counter})${ext}`)
  }
}
