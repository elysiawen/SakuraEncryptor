/**
 * The optional metadata block, as the Service Worker sees it.
 *
 * The block sits between the preview and the body and is variable length, so a
 * reader that ignores it computes the wrong body offset and decrypts every
 * block from the wrong byte — the file plays as noise. That is silent and easy
 * to miss, which is exactly why it needs a test that decrypts real bytes.
 *
 * The worker is loaded with stubs for the globals it expects, then driven
 * through its real `createSession` / `handleFullRequest` path.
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-meta-'))
const python = path.join(REPO, '.venv', 'Scripts', 'python.exe')

/** Produce a container with the Python writer, the format's reference. */
function pythonContainer(name, { meta, size = 40_000 }) {
  const script = `
import json, sys
from pathlib import Path
from ske_cli.crypto import encrypt_file
src = Path(sys.argv[1]); dst = Path(sys.argv[2])
meta = json.loads(sys.argv[3]) if sys.argv[3] else None
encrypt_file(src, dst, "pw", meta=meta, store_name=meta is not None)
`
  const src = path.join(tmp, `${crypto.randomUUID()}.bin`)
  fs.writeFileSync(src, Buffer.alloc(size, 11))
  const dst = path.join(tmp, `${crypto.randomUUID()}.ske`)
  execFileSync(python, ['-c', script, src, dst, meta ? JSON.stringify({ name }) : ''], {
    cwd: REPO,
    env: { ...process.env, PYTHONPATH: REPO, PYTHONIOENCODING: 'utf-8' },
  })
  return { container: fs.readFileSync(dst), plain: fs.readFileSync(src) }
}

// ── Load the real worker with the globals it expects ──────────────────────
// It is a classic worker script, not a module, so it is evaluated with a shim
// scope rather than imported.
const swSource = fs.readFileSync(path.join(ROOT, 'public', 'sw-decrypt.js'), 'utf8')

function loadWorker(upstreamBytes) {
  const listeners = []
  const self = {
    addEventListener: (type, fn) => listeners.push({ type, fn }),
    skipWaiting: () => {},
    clients: { claim: async () => {} },
    location: { origin: 'http://localhost' },
    registration: {},
  }
  // The worker fetches the container through `fetch`; serve it from memory.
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
  // `masterPassword` is module state set through a `message` event, so the
  // worker is driven the way the page drives it rather than poking internals.
  // `__listeners` is injected so the caller can deliver that event.
  const fn = new Function(
    ...names,
    '__listeners',
    `${swSource}\n;return { createSession, handleFullRequest, listeners: __listeners }`,
  )
  const api = fn(...names.map((n) => scope[n]), listeners)
  return api
}

/** Deliver the password message the page would send. */
async function setPassword(worker, password) {
  for (const { type, fn } of worker.listeners) {
    if (type !== 'message') continue
    await fn({ data: { type: 'SET_PASSWORD', password } })
  }
}

// ── Checks ────────────────────────────────────────────────────────────────
{
  const { container, plain } = pythonContainer('我的电影.mkv', { meta: true })
  const worker = loadWorker(container)
  await setPassword(worker, 'pw')
  // Drive the real session path. Signature: (url, querySize, isLocal).
  const session = await worker.createSession('http://localhost/movie.ske', '', false)
  assert.ok(session, 'session created for a container with metadata')
  const bodyOffset = session.bodyOffset
  assert.ok(bodyOffset > 99, `body offset accounts for the block (${bodyOffset})`)

  // Decrypt the first block and compare against the plaintext: this is the
  // check that catches a wrong offset, because a wrong offset yields garbage
  // rather than an error.
  const response = await worker.handleFullRequest(session, 0, plain.length - 1)
  const decrypted = new Uint8Array(await response.arrayBuffer())
  assert.equal(decrypted.length, plain.length, 'full read length')
  assert.ok(
    Buffer.from(decrypted).equals(plain),
    'a container with metadata decrypts to the original bytes',
  )
  check('a container with metadata decrypts correctly through the worker')
}

{
  const { container, plain } = pythonContainer('old.mkv', { meta: false })
  const worker = loadWorker(container)
  await setPassword(worker, 'pw')
  const session = await worker.createSession('http://localhost/old.ske', '', false)
  assert.equal(session.bodyOffset, 99, 'no metadata leaves the body at the fixed probe')

  const response = await worker.handleFullRequest(session, 0, plain.length - 1)
  const decrypted = new Uint8Array(await response.arrayBuffer())
  assert.ok(
    Buffer.from(decrypted).equals(plain),
    'a container without metadata still decrypts',
  )
  check('a container without metadata still works')
}

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\nsw-metadata ok (${passed}/${passed})`)
// The worker registers top-level `setInterval` timers, which would keep the
// event loop alive forever; the checks are done, so end the process.
process.exit(0)
