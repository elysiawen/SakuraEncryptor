/**
 * useMetadata — read what a container says about itself.
 *
 * The block lives *inside the ciphertext*, which makes the obvious approach
 * wrong: every playback URL the app hands around is a decrypted stream, and a
 * decrypted stream no longer contains the block. Fetching one returns plaintext
 * and `readMeta` finds nothing — the container looks empty even when it is not.
 *
 * So there are exactly two ways to get the bytes:
 *
 *   - a local file the user picked, which is the container itself;
 *   - `/ske-raw` or `/ske-raw-local`, which serve the container untouched.
 *
 * Absence is not an error. Containers written before the block existed have
 * none, and they still decrypt and play — so the caller gets `meta: null` and
 * says so, rather than showing a failure the user cannot act on.
 */
import { ref } from 'vue'
import { readMeta } from './useCrypto.js'

/** Where the app keeps the master password for the Service Worker. */
const PASSWORD_KEY = 'ske_password'

/**
 * The first window, and the one that answers almost every read.
 *
 * `readMeta` looks at the fixed probe (99 bytes), then the metadata header at
 * `99 + THUMB_LEN`, then the block itself — all within a few hundred bytes of
 * the front unless the container carries a preview. This window covers a
 * preview up to ~64 KB, which is well past what the writer produces, so in
 * practice one request answers the whole inspection.
 */
const PROBE_WINDOW = 128 * 1024

/**
 * What an unbounded `slice()` resolves to.
 *
 * `readMeta` never asks for "the rest" in practice — every read it makes is
 * bounded — but a slice without an end has to mean something finite. The block
 * is capped at 64 KiB, so this is comfortably more than any honest answer.
 */
const META_READ_WINDOW = 128 * 1024

/** Raw-container routes served by the worker. */
export const RAW_PROXY_PATH = '/ske-raw'
export const RAW_LOCAL_PATH = '/ske-raw-local'

/**
 * Best-effort media type for a file name, for the "read now" column.
 *
 * This is deliberately the *derived* value: it is what the client can tell from
 * the name it currently sees, and the panel keeps it apart from the type the
 * container stores. When the name has been damaged the two differ, and that
 * difference is the information worth showing.
 */
const MIME_BY_EXT = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mkv: 'video/x-matroska',
  webm: 'video/webm',
  mov: 'video/quicktime',
  avi: 'video/x-msvideo',
  ts: 'video/mp2t',
  flv: 'video/x-flv',
  wmv: 'video/x-ms-wmv',
  mpg: 'video/mpeg',
  mpeg: 'video/mpeg',
  '3gp': 'video/3gpp',
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  wma: 'audio/x-ms-wma',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  avif: 'image/avif',
  heic: 'image/heif',
}

export function guessMimeFromName(name = '') {
  const clean = String(name).split('?')[0].split('#')[0]
  const dot = clean.lastIndexOf('.')
  const ext = dot >= 0 ? clean.slice(dot + 1).toLowerCase() : ''
  return MIME_BY_EXT[ext] || 'application/octet-stream'
}

/**
 * Build a URL that returns the container bytes without decrypting them.
 *
 * `rawUrl` is the storage's own URL (remote) or the `/ske-local/` path
 * (local). The local case is rewritten to `/ske-raw-local/` because
 * `/ske-local/` decrypts — that is the whole reason this helper exists.
 */
export function buildRawUrl(rawUrl, { isLocal = false } = {}) {
  if (!rawUrl) return ''
  if (!isLocal) return `${RAW_PROXY_PATH}?url=${encodeURIComponent(rawUrl)}`

  // `/ske-local/<path>` → `/ske-raw-local/<path>`, keeping the path verbatim.
  const path = String(rawUrl).replace(/^\/ske-local\/?/, '')
  return `${RAW_LOCAL_PATH}/${path}`
}

export function useMetadata() {
  const loading = ref(false)
  const error = ref('')
  const info = ref(null)

  /**
   * Read the metadata of a container.
   *
   * `source` is `{ file }` for a local file, or `{ rawUrl, isLocal }` for
   * anything that has to go through the worker. `facts` carries what the
   * caller already knows, so the panel can show it beside the stored values.
   */
  async function read(source, facts = {}) {
    loading.value = true
    error.value = ''
    info.value = null

    try {
      const secret = sessionStorage.getItem(PASSWORD_KEY)
      if (!secret) {
        // Nothing to decrypt with: the panel reports this as a plain message
        // rather than pretending the container has no metadata.
        error.value = facts.noKeyMessage || 'NO_KEY'
        return null
      }

      let blob = source.file || null
      let plainSize = null
      if (!blob) {
        const url = source.rawUrl || buildRawUrl(source.url, { isLocal: source.isLocal })
        blob = new RemoteBlob(url)
        // The plaintext size rides on the same response, so it costs one small
        // request rather than a separate round trip.
        plainSize = await blob.plainSize()
      }

      const meta = blob ? await readMeta(blob, secret) : {}
      info.value = {
        name: facts.name || '',
        // The plaintext length, never the container length: the container is
        // larger by the header, the preview, and one tag per block, so using it
        // here would compare two different quantities and report a truncation
        // that never happened. `facts.size` is the caller's best guess and is
        // only used when the worker could not derive the real one.
        size: plainSize ?? facts.size ?? 0,
        mime: facts.mime || '',
        encrypted: facts.encrypted !== false,
        // `readMeta` returns `{}` when the block is absent; normalise that to
        // null so the panel has one shape to test.
        meta: meta && Object.keys(meta).length ? meta : null,
      }
      return info.value
    } catch (err) {
      error.value = err?.message || String(err)
      return null
    } finally {
      loading.value = false
    }
  }

  function reset() {
    loading.value = false
    error.value = ''
    info.value = null
  }

  return { loading, error, info, read, reset }
}

/**
 * A read-only Blob stand-in that fetches only the ranges asked for.
 *
 * `readMeta` inspects the container in three small pieces — the fixed probe,
 * the metadata header, then the block itself — so pulling a whole megabyte to
 * answer it is off by three orders of magnitude. A real `Blob` cannot do this
 * over the network, but `readMeta` only ever calls `slice()` and `arrayBuffer()`
 * on what `slice()` returns, so this satisfies it exactly.
 *
 * Every response is cached by range: the probe is read twice (once for the
 * plaintext size, once by `readMeta`) and the second read must be free.
 */
class RemoteBlob {
  constructor(url) {
    this.url = url
    this.ranges = new Map()
    this.meta = null
  }

  /**
   * The plaintext size the worker derived, or null when it did not say.
   *
   * Goes through `read()` rather than fetching directly, so the window it pulls
   * is registered and every later read inside it is free.
   */
  async plainSize() {
    if (!this.meta) await this.read(0, PROBE_WINDOW - 1)
    return this.meta?.plainSize ?? null
  }

  /** A slice of the container, fetched on demand. */
  slice(start = 0, end = Infinity) {
    const from = Math.max(0, Math.floor(start))
    // `Blob.slice` uses an exclusive end; an unbounded end means "the rest",
    // which for this purpose is bounded by the metadata cap anyway.
    const to = Number.isFinite(end) ? Math.max(from, Math.ceil(end) - 1) : from + META_READ_WINDOW
    return new RemoteSlice(this, from, to)
  }

  /** Fetch `[start, end]` inclusive, reusing any overlapping cached response. */
  async read(start, end) {
    // Any cached window that already covers the request answers it for free.
    // `readMeta` makes three reads that all fall inside the first window, so
    // without this the probe would be fetched four times over.
    for (const cached of this.ranges.values()) {
      if (cached.start <= start && cached.end >= end) {
        const bytes = await cached.promise
        const offset = start - cached.start
        return bytes.subarray(offset, offset + (end - start + 1))
      }
    }

    const entry = { start, end, promise: this.#fetch(start, end) }
    this.ranges.set(`${start}-${end}`, entry)
    return entry.promise
  }

  async #fetch(start, end) {
    const response = await fetch(this.url, {
      headers: { Range: `bytes=${start}-${end}` },
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)

    // Recorded once: the header is identical on every response for this route.
    if (!this.meta) {
      const raw = response.headers.get('X-SKE-Plain-Size')
      const parsed = raw === null ? null : Number(raw)
      this.meta = {
        plainSize: Number.isFinite(parsed) && parsed >= 0 ? parsed : null,
      }
    }

    return new Uint8Array(await response.arrayBuffer())
  }
}

/** What `RemoteBlob.slice()` returns: bytes for one range, fetched lazily. */
class RemoteSlice {
  constructor(parent, start, end) {
    this.parent = parent
    this.start = start
    this.end = end
  }

  async arrayBuffer() {
    const bytes = await this.parent.read(this.start, this.end)
    const want = this.end - this.start + 1

    // `read()` may hand back a view onto a larger cached window, and a view's
    // `buffer` is the *whole* window — copying the exact range keeps this
    // indistinguishable from a real `Blob.slice().arrayBuffer()`.
    if (bytes.length === want && bytes.byteOffset === 0 && bytes.buffer.byteLength === want) {
      return bytes.buffer
    }
    return bytes.slice(0, want).buffer
  }
}
