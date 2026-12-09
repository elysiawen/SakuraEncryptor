/**
 * The content type a container is served with.
 *
 * The worker used to infer it from the URL alone. That is wrong for any file
 * whose name lost its extension: the container still says what it holds, but
 * the answer was `application/octet-stream`, which a browser will not play.
 *
 * The stored type now wins. This drives the real worker and checks the response
 * header, because the failure is invisible otherwise — the bytes decrypt fine,
 * they are just labelled wrong, and the media element refuses them.
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const REPO = path.resolve(ROOT, '..')

let passed = 0
function check(name) {
  passed += 1
  console.log(`  ok   ${name}`)
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-mime-'))
const python = path.join(REPO, '.venv', 'Scripts', 'python.exe')

/** Build a container with metadata recording [name] and its type. */
function container(name, { meta = true, size = 60_000 } = {}) {
  const src = path.join(tmp, `${crypto.randomUUID()}-${name}`)
  fs.writeFileSync(src, Buffer.alloc(size, 9))
  const dst = path.join(tmp, `${crypto.randomUUID()}.ske`)
  const script = `
import sys
from pathlib import Path
from ske_cli.crypto import encrypt_file
encrypt_file(Path(sys.argv[1]), Path(sys.argv[2]), "pw", store_name=${meta ? 'True' : 'False'})
`
  execFileSync(python, ['-c', script, src, dst], {
    cwd: REPO,
    env: { ...process.env, PYTHONPATH: REPO, PYTHONIOENCODING: 'utf-8' },
  })
  return fs.readFileSync(dst)
}

const swSource = fs.readFileSync(path.join(ROOT, 'public', 'sw-decrypt.js'), 'utf8')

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
  const fn = new Function(...names, '__listeners', `${swSource}\n;return { listeners: __listeners }`)
  fn(...names.map((n) => scope[n]), listeners)
  return listeners
}

async function send(listeners, data) {
  for (const { type, fn } of listeners) {
    if (type === 'message') await fn({ data })
  }
}

/** Fetch through the worker and return the response headers. */
async function routeFetch(listeners, pathAndQuery) {
  let handled = null
  for (const { type, fn } of listeners) {
    if (type !== 'fetch') continue
    await fn({
      request: new Request(`http://localhost${pathAndQuery}`, {
        headers: { Range: 'bytes=0-1023' },
      }),
      respondWith: (p) => {
        handled = p
      },
    })
  }
  assert.ok(handled, `no handler matched ${pathAndQuery}`)
  const response = await handled
  return { response, type: response.headers.get('Content-Type') }
}

// ── The stored type wins over a nameless URL ──────────────────────────────
{
  // Written as a video, requested through a URL with no extension at all.
  const bytes = container('real-movie.mkv')
  const listeners = loadWorker(bytes)
  await send(listeners, { type: 'SET_PASSWORD', password: 'pw' })

  const target = encodeURIComponent('http://localhost/nameless')
  const { type } = await routeFetch(listeners, `/ske-decrypt?url=${target}`)

  assert.equal(type, 'video/x-matroska', `served as ${type}`)
  check('a nameless container is served with its stored type')
}

// ── An image is not served as a video ─────────────────────────────────────
{
  const bytes = container('cover.jpg')
  const listeners = loadWorker(bytes)
  await send(listeners, { type: 'SET_PASSWORD', password: 'pw' })

  const target = encodeURIComponent('http://localhost/nameless')
  const { type } = await routeFetch(listeners, `/ske-decrypt?url=${target}`)

  assert.equal(type, 'image/jpeg', `served as ${type}`)
  check('an image container is served as an image')
}

// ── A name that does say the type still works ─────────────────────────────
{
  // The stored type and the name agree here; either source gives the same
  // answer, so this guards against the fallback breaking the normal case.
  const bytes = container('movie.mp4')
  const listeners = loadWorker(bytes)
  await send(listeners, { type: 'SET_PASSWORD', password: 'pw' })

  const target = encodeURIComponent('http://localhost/movie.mp4.ske')
  const { type } = await routeFetch(listeners, `/ske-decrypt?url=${target}`)

  assert.equal(type, 'video/mp4', `served as ${type}`)
  check('a named container is unaffected')
}

// ── No stored type falls back to the name, honestly ───────────────────────
{
  const bytes = container('plain.mkv', { meta: false })
  const listeners = loadWorker(bytes)
  await send(listeners, { type: 'SET_PASSWORD', password: 'pw' })

  // No block, so the name is all there is — and here it does say video.
  const target = encodeURIComponent('http://localhost/plain.mkv.ske')
  const { type } = await routeFetch(listeners, `/ske-decrypt?url=${target}`)
  assert.equal(type, 'video/x-matroska', `served as ${type}`)
  check('without a stored type the name is used')

  // And with no name either, the honest answer is octet-stream, not a guess.
  const namelessListeners = loadWorker(bytes)
  await send(namelessListeners, { type: 'SET_PASSWORD', password: 'pw' })
  const nameless = await routeFetch(
    namelessListeners,
    `/ske-decrypt?url=${encodeURIComponent('http://localhost/plain')}`,
  )
  assert.equal(nameless.type, 'application/octet-stream', `served as ${nameless.type}`)
  check('with neither, the answer stays honest')
}

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\nsw-mime ok (${passed}/${passed})`)
process.exit(0)
