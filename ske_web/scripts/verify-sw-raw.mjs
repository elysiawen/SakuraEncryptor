/**
 * The raw-container route, as the Service Worker serves it.
 *
 * Every other route in the worker returns plaintext. That is right for playback
 * and fatal for metadata: the block lives inside the ciphertext, so a decrypted
 * stream no longer contains it. Reading through the playback URL therefore
 * finds nothing and the panel claims "no metadata" for a container that has it.
 *
 * This drives the real worker and checks the two routes it must keep apart:
 *
 *   - `/ske-raw?url=…`         the container bytes, untouched
 *   - `/ske-decrypt?url=…`     plaintext, and it must NOT contain the block
 *
 * The second check is the one that pins the bug: it proves the routes differ,
 * so a future change cannot quietly route metadata through decryption again.
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readMeta } from '../src/composables/useCrypto.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const REPO = path.resolve(ROOT, '..')

let passed = 0
function check(name) {
  passed += 1
  console.log(`  ok   ${name}`)
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-raw-'))
const python = path.join(REPO, '.venv', 'Scripts', 'python.exe')

/**
 * Produce a container with the Python writer, the format's reference.
 *
 * The default metadata is what a real client writes, so the checks below prove
 * the stored type and size survive — not just a name a test injected by hand.
 * The source keeps the caller's name so the recorded type is the matching one.
 */
function pythonContainer(name, { meta = true, size = 40_000 } = {}) {
  const script = `
import json, sys
from pathlib import Path
from ske_cli.crypto import encrypt_file
src = Path(sys.argv[1]); dst = Path(sys.argv[2])
mode = sys.argv[3]
if mode == "default":
    encrypt_file(src, dst, "pw")
elif mode == "named":
    encrypt_file(src, dst, "pw", meta={"name": json.loads(sys.argv[4])})
else:
    encrypt_file(src, dst, "pw", store_name=False)
`
  const src = path.join(tmp, `${crypto.randomUUID()}-${name}`)
  fs.writeFileSync(src, Buffer.alloc(size, 11))
  const dst = path.join(tmp, `${crypto.randomUUID()}.ske`)
  const mode = meta ? 'default' : 'none'
  execFileSync(python, ['-c', script, src, dst, mode, JSON.stringify(name)], {
    cwd: REPO,
    env: { ...process.env, PYTHONPATH: REPO, PYTHONIOENCODING: 'utf-8' },
  })
  return { container: fs.readFileSync(dst), plain: fs.readFileSync(src) }
}

const swSource = fs.readFileSync(path.join(ROOT, 'public', 'sw-decrypt.js'), 'utf8')

/** Load the worker with the globals it expects, backed by an in-memory file. */
function loadWorker(upstreamBytes) {
  const listeners = []
  const self = {
    addEventListener: (type, fn) => listeners.push({ type, fn }),
    skipWaiting: () => {},
    clients: { claim: async () => {}, matchAll: async () => [] },
    location: { origin: 'http://localhost' },
    registration: {},
  }

  const fetchStub = async (url, options = {}) => {
    const range = options.headers?.Range
    if (!range) {
      return new Response(upstreamBytes, {
        status: 200,
        headers: { 'Content-Length': String(upstreamBytes.length) },
      })
    }
    const m = /bytes=(\d+)-(\d*)/.exec(range)
    const start = Number(m[1])
    const end = m[2] ? Number(m[2]) : upstreamBytes.length - 1
    const slice = upstreamBytes.subarray(start, Math.min(end + 1, upstreamBytes.length))
    return new Response(slice, {
      status: 206,
      headers: {
        'Content-Range': `bytes ${start}-${start + slice.length - 1}/${upstreamBytes.length}`,
        'Content-Length': String(slice.length),
      },
    })
  }

  const scope = {
    self,
    Response,
    Request,
    Headers,
    URL,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    ArrayBuffer,
    crypto: globalThis.crypto,
    console,
    fetch: fetchStub,
    caches: { open: async () => ({ match: async () => undefined, put: async () => {} }) },
  }

  const names = Object.keys(scope)
  const fn = new Function(
    ...names,
    '__listeners',
    `${swSource}\n;return { listeners: __listeners }`,
  )
  fn(...names.map((n) => scope[n]), listeners)
  return listeners
}

/** Deliver a message the page would send. */
async function send(listeners, data) {
  for (const { type, fn } of listeners) {
    if (type !== 'message') continue
    await fn({ data })
  }
}

/** Run one fetch through the worker's own listener. */
async function routeFetch(listeners, pathAndQuery) {
  let handled = null
  for (const { type, fn } of listeners) {
    if (type !== 'fetch') continue
    await fn({
      request: new Request(`http://localhost${pathAndQuery}`, {
        headers: { Range: 'bytes=0-1048575' },
      }),
      respondWith: (p) => {
        handled = p
      },
    })
  }
  assert.ok(handled, `no handler matched ${pathAndQuery}`)
  return handled
}

// ── Checks ────────────────────────────────────────────────────────────────
{
  const { container } = pythonContainer('我的电影.mkv')
  const listeners = loadWorker(container)
  await send(listeners, { type: 'SET_PASSWORD', password: 'pw' })

  const target = encodeURIComponent('http://localhost/movie.ske')

  // 1. The raw route returns the container itself.
  const rawResponse = await routeFetch(listeners, `/ske-raw?url=${target}`)
  const raw = Buffer.from(await rawResponse.arrayBuffer())
  assert.ok(raw.length > 0, 'raw route returned bytes')
  assert.equal(
    raw.subarray(0, 8).toString('latin1'),
    'SakuraEK',
    'raw route returns the container magic, not plaintext',
  )
  // The metadata block is present in these bytes, which is the whole point.
  assert.ok(raw.includes(Buffer.from('SKEM', 'ascii')), 'raw bytes contain the metadata block')
  check('/ske-raw returns the untouched container')

  // 2. The decrypt route returns plaintext and must not contain the block.
  const plainResponse = await routeFetch(listeners, `/ske-decrypt?url=${target}`)
  const plain = Buffer.from(await plainResponse.arrayBuffer())
  assert.ok(plain.length > 0, 'decrypt route returned bytes')
  assert.equal(
    plain.subarray(0, 8).toString('latin1') === 'SakuraEK',
    false,
    'decrypt route returns plaintext, not the container',
  )
  assert.equal(
    plain.includes(Buffer.from('SKEM', 'ascii')),
    false,
    'plaintext no longer contains the metadata block — which is why reading it there fails',
  )
  check('/ske-decrypt returns plaintext with no metadata block')

  // 3. The two routes must disagree; if they ever agree the bug is back.
  assert.ok(!raw.equals(plain), 'raw and decrypted bytes differ')
  check('the two routes are not interchangeable')

  // 4. The whole reason the route exists: the block must be readable from it.
  //    This is the assertion the user's report reduces to — a container that
  //    has metadata, read through the raw route, must yield it.
  const meta = await readMeta(new Blob([raw]), 'pw')
  // The default writer records the source name, which carries a UUID prefix so
  // concurrent runs cannot collide; the original name is its tail.
  assert.ok(meta.name && meta.name.endsWith('我的电影.mkv'), `stored name: ${meta.name}`)
  assert.equal(meta.mime, 'video/x-matroska', 'stored type comes back too')
  assert.equal(meta.size, 40_000, 'stored plaintext size comes back too')
  check('metadata is readable from the raw route')

  // 5. The response must carry the *plaintext* size, not the container size.
  //    The container is larger by the header, the preview, and one tag per
  //    block; reporting that number as the plaintext size makes the panel
  //    compare two different quantities and claim the file was truncated.
  const reported = Number(rawResponse.headers.get('X-SKE-Plain-Size'))
  assert.equal(reported, 40_000, `plain size header: ${reported}`)
  assert.notEqual(reported, raw.length, 'plain size is not the container size')
  check('the raw route reports the plaintext size, not the container size')
}

{
  // A container with no block must not be reported as broken by the raw route.
  const { container } = pythonContainer('old.mkv', { meta: false })
  const listeners = loadWorker(container)
  await send(listeners, { type: 'SET_PASSWORD', password: 'pw' })
  const target = encodeURIComponent('http://localhost/old.ske')
  const rawResponse = await routeFetch(listeners, `/ske-raw?url=${target}`)
  const raw = Buffer.from(await rawResponse.arrayBuffer())
  assert.equal(raw.includes(Buffer.from('SKEM', 'ascii')), false, 'no block in an old container')
  check('a container without metadata still serves raw bytes')
}

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\nsw-raw ok (${passed}/${passed})`)
// The worker registers top-level timers, which would keep the loop alive.
process.exit(0)
