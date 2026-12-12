/**
 * Reading a container's header, and writing its preview out.
 *
 * A container's preview is a JPEG envelope inside the header: public in length
 * and unlocked by the same password as the body. That makes two operations cheap
 * enough to do on their own — ask a picked file whether it is a container at all
 * (and whether it carries a preview), and write that preview next to a decrypted
 * file.
 *
 * The extension is never consulted: a library stores containers under the
 * encrypted token itself, without `.ske`, so only the magic bytes are
 * trustworthy.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { looksLikeContainer, parsePrefix, PROBE_SIZE, readThumbnail } from './ske-format.js'
import { uniquePath } from './fs-names.js'

/**
 * A local file shaped like the reader's `{ size, read }` source.
 *
 * Only probes and previews use it: a container's preview sits right after the
 * header, so this never touches the encrypted body.
 */
export async function openFileSource(filePath) {
  const handle = await fsp.open(filePath, 'r')
  const { size } = await handle.stat()
  return {
    size,
    read: async (offset, length) => {
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await handle.read(buffer, 0, length, offset)
      return buffer.subarray(0, bytesRead)
    },
    close: () => handle.close(),
  }
}

/** Read a local file's container header, or null when it is not a container. */
export async function probeContainer(filePath) {
  let source = null
  try {
    source = await openFileSource(filePath)
    const probe = await source.read(0, PROBE_SIZE)
    if (!looksLikeContainer(probe)) return null
    return parsePrefix(probe)
  } catch {
    return null
  } finally {
    await source?.close().catch(() => {})
  }
}

/** True when a container carries a preview, decided by its header alone. */
export async function hasPreview(filePath) {
  const prefix = await probeContainer(filePath)
  return !!prefix && prefix.thumbLen > 0
}

/**
 * Write the container's preview next to the plaintext file.
 *
 * The preview is a JPEG envelope inside the container, unlocked by the same
 * password, so exporting it costs one more header read and no extra key.
 *
 * @param {object} job
 * @param {string} job.containerPath  the `.ske` side
 * @param {string} job.outPath        the decrypted side, whose name the cover borrows
 * @param {string} job.password
 */
export async function writeCover({ containerPath, outPath, password }) {
  if (!outPath || !password) return

  let source = null
  try {
    source = await openFileSource(path.resolve(containerPath))
    const thumbnail = await readThumbnail(source, password)
    if (!thumbnail) return
    const name = `${path.parse(outPath).name}.jpg`
    const coverPath = await uniquePath(path.dirname(outPath), name)
    await fsp.writeFile(coverPath, thumbnail)
  } finally {
    await source?.close().catch(() => {})
  }
}
