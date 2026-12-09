/**
 * How much of a container is transferred to read its metadata.
 *
 * The block sits within a few hundred bytes of the front, so pulling the whole
 * container to answer "what does this file say about itself?" would be wrong by
 * orders of magnitude — and on a 4 GB video that is the difference between
 * instant and unusable.
 *
 * `readMeta` inspects three small pieces via `Blob.slice()`; the job here is to
 * prove the transport behind those slices stays small, and that it stays
 * *correct* while doing so (a cheap read that returns nothing is no good).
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-cost-'))
const python = path.join(REPO, '.venv', 'Scripts', 'python.exe')

/** Build a container of roughly `size` bytes, with metadata. */
function build(size, { storeName = true } = {}) {
  const src = path.join(tmp, `${crypto.randomUUID()}-movie.mkv`)
  fs.writeFileSync(src, Buffer.alloc(size, 7))
  const dst = path.join(tmp, `${crypto.randomUUID()}.ske`)
  const script = `
import sys
from pathlib import Path
from ske_cli.crypto import encrypt_file
encrypt_file(Path(sys.argv[1]), Path(sys.argv[2]), "pw", store_name=${storeName ? 'True' : 'False'})
`
  execFileSync(python, ['-c', script, src, dst], {
    cwd: REPO,
    env: { ...process.env, PYTHONPATH: REPO, PYTHONIOENCODING: 'utf-8' },
  })
  return fs.readFileSync(dst)
}

/**
 * Drive `useMetadata` against an in-memory container, counting every byte the
 * fake transport actually hands over.
 */
async function readWithCost(container, plainSize) {
  const calls = []
  let served = 0

  globalThis.fetch = async (_url, options = {}) => {
    const m = /bytes=(\d+)-(\d+)/.exec(options.headers?.Range || '')
    if (!m) throw new Error('metadata reads must be ranged')
    const start = Number(m[1])
    const end = Math.min(Number(m[2]), container.length - 1)
    const slice = container.subarray(start, end + 1)
    served += slice.length
    calls.push(`${start}-${end}`)
    return new Response(slice, {
      status: 206,
      headers: { 'X-SKE-Plain-Size': String(plainSize) },
    })
  }
  globalThis.sessionStorage = { getItem: () => 'pw' }

  // A fresh module per call: the composable keeps no state across instances,
  // but the query string guarantees a clean import too.
  const moduleUrl = new URL('../src/composables/useMetadata.js', import.meta.url)
  moduleUrl.search = `?t=${crypto.randomUUID()}`
  const mod = await import(moduleUrl.href)
  const panel = mod.useMetadata()
  const info = await panel.read({ url: 'http://localhost/container.ske' }, { name: 'movie.mkv' })
  return { info, calls, served }
}

// ── A large container must not be downloaded ──────────────────────────────
{
  const plain = 3 * 1024 * 1024
  const container = build(plain)
  const { info, calls, served } = await readWithCost(container, plain)

  assert.ok(info?.meta, 'metadata was read')
  assert.equal(info.meta.size, plain, 'stored plaintext size is correct')
  assert.equal(info.meta.mime, 'video/x-matroska', 'stored type is correct')

  // One request: the window covers the probe, the header, and the block.
  assert.equal(calls.length, 1, `one ranged request, got ${calls.length}: ${calls.join(', ')}`)

  // The point of the test: a few percent of the container, never all of it.
  assert.ok(
    served < container.length / 10,
    `transferred ${served} of ${container.length} bytes — more than a tenth`,
  )
  check(`a 3 MiB container costs ${served} bytes (${((served / container.length) * 100).toFixed(1)}%)`)
}

// ── The saving must not come from skipping the read ───────────────────────
{
  // A container smaller than the window is served whole; that is fine, but the
  // metadata must still come back, which proves the window is not a floor that
  // truncates small files.
  const plain = 100_000
  const container = build(plain)
  const { info, calls } = await readWithCost(container, plain)
  assert.ok(info?.meta?.name, 'small container still yields metadata')
  assert.equal(calls.length, 1, 'still one request')
  check('a small container is read correctly in one request')
}

// ── A container with no block must not look like a failure ────────────────
{
  const container = build(1000, { storeName: false })
  const { info, calls } = await readWithCost(container, 1000)
  assert.equal(info?.meta, null, 'absent metadata is null, not an error')
  assert.equal(calls.length, 1, 'still one request')
  check('a container without metadata still costs one request')
}

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\nmeta-cost ok (${passed}/${passed})`)
process.exit(0)
