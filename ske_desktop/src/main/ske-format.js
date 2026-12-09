/**
 * SKE container reader (format version 001), Node implementation.
 *
 * This mirrors `ske_cli/crypto.py` byte for byte; the format spec lives in
 * `docs/SKE-FORMAT.md`. Only the read path is implemented here, because the
 * desktop client reuses the browser's writer (`ske_web/src/composables/
 * useCrypto.js`) for anything it needs to encrypt.
 *
 * Layout:
 *   Header    55 B  MAGIC(8) VERSION(3) SALT(16) MASTER_IV(12) SHMAC(16)
 *   Options   22 B  KEY_CHECK(16) KDF_ITERATIONS(5) FLAGS(1)
 *   Envelope  22+N  "SKETH" NONCE(12) THUMB_LEN(5) THUMB_CT(N)
 *   Body      blocks of AES-256-GCM(chunk) || TAG(16)
 */
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'

export const MAGIC = Buffer.from('SakuraEK', 'ascii')
export const VERSION = Buffer.from('001', 'ascii')
export const THUMB_MAGIC = Buffer.from('SKETH', 'ascii')

export const SALT_SIZE = 16
export const IV_SIZE = 12
export const TAG_SIZE = 16
export const SHMAC_SIZE = 16
export const KEY_CHECK_SIZE = 16
export const KDF_ITERATIONS_SIZE = 5
export const OPTIONS_FLAGS_SIZE = 1
export const OPTIONS_SIZE = KEY_CHECK_SIZE + KDF_ITERATIONS_SIZE + OPTIONS_FLAGS_SIZE // 22

export const HEADER_SIZE = MAGIC.length + VERSION.length + SALT_SIZE + IV_SIZE + SHMAC_SIZE // 55
export const AAD_PREFIX_SIZE = HEADER_SIZE - SHMAC_SIZE // 39
export const AAD_SIZE = AAD_PREFIX_SIZE + OPTIONS_SIZE // 61

export const THUMB_NONCE_SIZE = 12
export const THUMB_LEN_SIZE = 5
export const THUMB_HEADER_SIZE = THUMB_MAGIC.length + THUMB_NONCE_SIZE + THUMB_LEN_SIZE // 22
export const PROBE_SIZE = HEADER_SIZE + OPTIONS_SIZE + THUMB_HEADER_SIZE // 99

/**
 * Metadata block, between the preview and the body.
 *
 * Holds the original name and MIME type as JSON, encrypted with the same key
 * and bound by the same AAD as the body. Absent entirely in containers written
 * before it existed — no magic, no length — so a reader peeks for the magic
 * where the body would otherwise start.
 */
export const META_MAGIC = Buffer.from('SKEM', 'ascii')
export const META_NONCE_SIZE = 12
export const META_LEN_SIZE = 5
export const META_HEADER_SIZE = META_MAGIC.length + META_NONCE_SIZE + META_LEN_SIZE // 21
// Far past any honest name, small enough that a corrupted length cannot be
// used to exhaust memory.
export const META_MAX_SIZE = 64 * 1024

export const CHUNK_SIZE = 1024 * 1024
export const ENC_BLOCK_SIZE = CHUNK_SIZE + TAG_SIZE

export const KDF_ITERATIONS = 100_000
export const MAX_KDF_ITERATIONS = 2_000_000
const KEY_CHECK_LABEL = Buffer.from('ske-keycheck', 'ascii')

/**
 * Cheapest possible container test: the 8-byte magic.
 *
 * A plain file (one the user dropped into the tree by hand, or uploaded without
 * encryption) has no magic, so callers can pass it through untouched instead of
 * reporting an invalid container.
 */
export function looksLikeContainer(probe) {
  return !!probe && probe.length >= MAGIC.length && probe.subarray(0, MAGIC.length).equals(MAGIC)
}

/**
 * Parse the fixed part of a container from its first PROBE_SIZE bytes.
 *
 * The returned `bodyOffset` is where the first encrypted block starts, so a
 * reader can jump straight to any block without scanning the whole file.
 *
 * `metaLen` is the metadata block's total length when the caller has already
 * seen one — it is variable, so it cannot be part of the fixed probe. Pass 0
 * (the default) for a container written before the block existed.
 */
export function parsePrefix(probe, metaLen = 0) {
  if (!probe || probe.length < PROBE_SIZE) {
    throw new Error('File too small to be a valid .ske container')
  }
  if (!probe.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('Invalid magic number: not a .ske file')
  }
  const version = probe.subarray(MAGIC.length, MAGIC.length + VERSION.length).toString('ascii')
  if (version !== VERSION.toString('ascii')) {
    throw new Error(`Unsupported .ske version: ${version}`)
  }

  const salt = probe.subarray(MAGIC.length + VERSION.length, MAGIC.length + VERSION.length + SALT_SIZE)
  const masterIv = probe.subarray(AAD_PREFIX_SIZE - IV_SIZE, AAD_PREFIX_SIZE)
  const options = probe.subarray(HEADER_SIZE, HEADER_SIZE + OPTIONS_SIZE)

  const flags = options[KEY_CHECK_SIZE + KDF_ITERATIONS_SIZE]
  if (flags !== 0) throw new Error('Unsupported .ske options flags')

  const iterations = options.readUIntBE(KEY_CHECK_SIZE, KDF_ITERATIONS_SIZE)
  if (iterations < 1 || iterations > MAX_KDF_ITERATIONS) {
    throw new Error(`Unsupported KDF iteration count: ${iterations}`)
  }

  const thumbStart = HEADER_SIZE + OPTIONS_SIZE
  if (!probe.subarray(thumbStart, thumbStart + THUMB_MAGIC.length).equals(THUMB_MAGIC)) {
    throw new Error('Corrupted thumbnail envelope')
  }
  const thumbNonce = probe.subarray(
    thumbStart + THUMB_MAGIC.length,
    thumbStart + THUMB_MAGIC.length + THUMB_NONCE_SIZE,
  )
  const thumbLen = probe.readUIntBE(
    thumbStart + THUMB_MAGIC.length + THUMB_NONCE_SIZE,
    THUMB_LEN_SIZE,
  )

  return {
    // The header prefix and options block are the AAD for every body block;
    // keeping the raw slices avoids rebuilding them per block.
    aadPrefix: probe.subarray(0, AAD_PREFIX_SIZE),
    options,
    keyCheck: options.subarray(0, KEY_CHECK_SIZE),
    shmac: probe.subarray(AAD_PREFIX_SIZE, HEADER_SIZE),
    salt,
    masterIv,
    thumbNonce,
    thumbLen,
    iterations,
    bodyOffset: PROBE_SIZE + thumbLen + metaLen,
  }
}

/** PBKDF2-HMAC-SHA256, UTF-8 password, 32-byte key. */
export function deriveKey(password, salt, iterations = KDF_ITERATIONS) {
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > MAX_KDF_ITERATIONS) {
    throw new Error(`Unsupported KDF iteration count: ${iterations}`)
  }
  return crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), salt, iterations, 32, 'sha256')
}

export function computeKeyCheck(key) {
  return crypto.createHmac('sha256', key).update(KEY_CHECK_LABEL).digest().subarray(0, KEY_CHECK_SIZE)
}

/**
 * Reject a wrong password before touching a single block.
 *
 * Constant-time comparison matters here even offline: a timing oracle would let
 * an attacker brute-force the 16-byte probe instead of a full block decrypt.
 */
export function verifyKeyCheck(prefix, key) {
  const expected = computeKeyCheck(key)
  if (expected.length !== prefix.keyCheck.length || !crypto.timingSafeEqual(expected, prefix.keyCheck)) {
    throw new Error('Wrong password')
  }
}

/** nonce(i) = MASTER_IV XOR big-endian 12-byte block index. */
export function blockNonce(masterIv, index) {
  const nonce = Buffer.alloc(IV_SIZE)
  masterIv.copy(nonce)
  // Only the low 8 bytes of the counter are ever non-zero for real files.
  let remaining = index
  for (let i = IV_SIZE - 1; i >= 0 && remaining > 0; i -= 1) {
    nonce[i] ^= remaining & 0xff
    remaining = Math.floor(remaining / 256)
  }
  return nonce
}

/** AAD bound into every body block: 39-byte prefix followed by the options. */
export function blockAad(prefix) {
  return Buffer.concat([prefix.aadPrefix, prefix.options])
}

/**
 * Decrypt one block. `ciphertext` includes the trailing 16-byte GCM tag.
 */
export function decryptBlock(key, nonce, ciphertext, aad) {
  if (ciphertext.length < TAG_SIZE) {
    throw new Error('Truncated .ske block')
  }
  const body = ciphertext.subarray(0, ciphertext.length - TAG_SIZE)
  const tag = ciphertext.subarray(ciphertext.length - TAG_SIZE)

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce)
  decipher.setAAD(aad)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(body), decipher.final()])
}

/** THUMB_LEN is a 5-byte big-endian uint40 counting the ciphertext *and* tag. */
export function encodeThumbLength(length) {
  const buffer = Buffer.alloc(THUMB_LEN_SIZE)
  buffer.writeUIntBE(length, 0, THUMB_LEN_SIZE)
  return buffer
}

/** KDF_ITERATIONS is a 5-byte big-endian uint40, stored per container. */
export function encodeKdfIterations(iterations) {
  const buffer = Buffer.alloc(KDF_ITERATIONS_SIZE)
  buffer.writeUIntBE(iterations, 0, KDF_ITERATIONS_SIZE)
  return buffer
}

/**
 * Read the metadata block's header, if the container has one.
 *
 * Returns `null` when there is no block — a container written before it existed
 * goes straight from the preview to the body, which is why this is a peek and
 * not a fixed field in the probe. One extra `read` of 22 bytes is the whole
 * cost, and only for the readers that care about the name.
 */
export async function readMetaHeader(source, probe) {
  const prefix = parsePrefix(probe)
  const at = PROBE_SIZE + prefix.thumbLen
  const head = await source.read(at, META_HEADER_SIZE)
  if (head.length < META_MAGIC.length || !head.subarray(0, META_MAGIC.length).equals(META_MAGIC)) {
    return null
  }
  if (head.length < META_HEADER_SIZE) {
    throw new Error('Truncated metadata block')
  }
  const nonce = head.subarray(META_MAGIC.length, META_MAGIC.length + META_NONCE_SIZE)
  const len = head.readUIntBE(META_MAGIC.length + META_NONCE_SIZE, META_LEN_SIZE)
  if (len > META_MAX_SIZE) {
    // The length is attacker-controlled: reading it blindly would let a hostile
    // container ask for gigabytes.
    throw new Error(`Metadata block too large: ${len} bytes (limit ${META_MAX_SIZE})`)
  }
  return {
    nonce,
    len,
    blockLen: META_HEADER_SIZE + len,
    offset: at,
  }
}

/**
 * Decrypt the metadata block into its dict, or `{}` when there is none.
 *
 * An empty result is not an error: it means the container predates the block,
 * and the caller should fall back to the encrypted file name.
 */
export async function readMeta(source, password, probe = null) {
  const head = probe ? parsePrefix(probe) : parsePrefix(await source.read(0, PROBE_SIZE))
  const meta = await readMetaHeader(source, probe || (await source.read(0, PROBE_SIZE)))
  if (!meta || !meta.len) return {}

  const key = deriveKey(password, head.salt, head.iterations)
  verifyKeyCheck(head, key)

  const ciphertext = await source.read(meta.offset + META_HEADER_SIZE, meta.len)
  if (ciphertext.length !== meta.len) throw new Error('Truncated metadata block')

  const aad = Buffer.concat([
    head.aadPrefix,
    head.options,
    META_MAGIC,
    encodeThumbLength(meta.len),
  ])
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, meta.nonce)
  decipher.setAAD(aad)
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - TAG_SIZE))
  const plain = Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - TAG_SIZE)),
    decipher.final(),
  ])

  try {
    const parsed = JSON.parse(plain.toString('utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    // A block that decrypts but does not parse is corrupt. Treat it as absent
    // rather than failing the file: the name has another copy.
    return {}
  }
}

/** Serialise metadata to the block body, or an empty buffer for none. */
export function encodeMeta(meta) {
  if (!meta || !Object.keys(meta).length) return Buffer.alloc(0)
  // Sorted keys and no spaces, matching the Python writer: the same metadata
  // must produce the same bytes, or a re-encryption would differ for no reason.
  const ordered = {}
  for (const key of Object.keys(meta).sort()) ordered[key] = meta[key]
  return Buffer.from(JSON.stringify(ordered), 'utf8')
}

/**
 * The metadata written when the caller does not supply any.
 *
 * Three fields, because each one is something a damaged file name destroys:
 * the name itself, the media type (readers otherwise infer it *from the name*,
 * so `BROKEN.ske` makes it unknowable), and the plaintext size (recoverable
 * from the container geometry, but storing it saves a full decrypt and lets a
 * reader notice a truncated body).
 *
 * The media type comes from `mime` when the caller passes one, so this module
 * does not have to know the extension table the router keeps.
 */
export async function defaultMeta(src, mime = 'application/octet-stream') {
  const meta = { name: path.basename(src), mime }
  try {
    const stat = await fsp.stat(src)
    // The plaintext size, not the container size: the container is larger by
    // the header, the preview, and one GCM tag per block.
    meta.size = stat.size
  } catch {
    // A source that cannot be stat'ed will fail later anyway; the name and
    // type are still worth storing.
  }
  return meta
}

/**
 * Decrypt the preview envelope from a container.
 *
 * Costs `99 + THUMB_LEN` bytes (≈40 KB) instead of the 1 MiB first block, which
 * is the entire reason the envelope exists. Returns null when the container
 * carries no preview.
 */
export async function readThumbnail(source, password, probe = null) {
  // Callers that already probed the header pass it in: for a remote file one
  // `read` is one HTTP range request, so probing twice is worth avoiding.
  const raw = probe || (await source.read(0, PROBE_SIZE))
  // The preview always starts at the same place, so the metadata block after it
  // does not affect this read — pass 0 and keep it to one range request.
  const prefix = parsePrefix(raw)
  if (!prefix.thumbLen) return null

  const key = deriveKey(password, prefix.salt, prefix.iterations)
  verifyKeyCheck(prefix, key)

  const ciphertext = await source.read(PROBE_SIZE, prefix.thumbLen)
  if (ciphertext.length !== prefix.thumbLen) {
    throw new Error('Truncated thumbnail envelope')
  }

  const aad = Buffer.concat([
    prefix.aadPrefix,
    prefix.options,
    THUMB_MAGIC,
    encodeThumbLength(prefix.thumbLen),
  ])

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, prefix.thumbNonce)
  decipher.setAAD(aad)
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - TAG_SIZE))
  return Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - TAG_SIZE)),
    decipher.final(),
  ])
}

/**
 * Plaintext geometry of a container of `totalSize` bytes.
 *
 * `plainSize` is what the HTTP layer advertises as Content-Length; keeping it
 * exact is what makes seeking land on the right byte offset in the player.
 */
export function geometry(totalSize, bodyOffset) {
  const cipherSize = Math.max(0, totalSize - bodyOffset)
  const blocks = Math.ceil(cipherSize / ENC_BLOCK_SIZE)
  const plainSize = cipherSize - TAG_SIZE * blocks
  if (plainSize < 0) throw new Error('Corrupted .ske container: body shorter than its tags')
  return { blocks, plainSize, cipherSize }
}
