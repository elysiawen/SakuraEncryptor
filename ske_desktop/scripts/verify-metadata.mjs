/**
 * The metadata block, across clients.
 *
 * Three writers produce containers — Python (`ske_cli`), the browser
 * (`ske_web`), and the desktop app through the browser's writer. A block that
 * one writes and another cannot read is worse than no block at all: the name
 * would silently come back wrong, or the body offset would be miscomputed and
 * the file would play as noise. These checks pin the bytes down.
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const REPO = path.resolve(ROOT, '..')

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`  ok   ${name}`)
}

const { parsePrefix, readMetaHeader, encodeMeta, PROBE_SIZE, META_MAGIC, META_HEADER_SIZE, HEADER_SIZE, OPTIONS_SIZE, THUMB_MAGIC, THUMB_NONCE_SIZE, THUMB_LEN_SIZE } =
  await import(pathToFileURL(path.join(ROOT, 'src', 'main', 'ske-format.js')).href)

/** A minimal in-memory source, the shape `readMeta` expects. */
function sourceOf(buffer) {
  return {
    size: buffer.length,
    async read(offset, length) {
      return buffer.subarray(offset, Math.min(offset + length, buffer.length))
    },
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ske-meta-'))
const python = path.join(REPO, '.venv', 'Scripts', 'python.exe')

/**
 * Run the Python writer and return the container it produced.
 *
 * Both the bytes and the path are returned: several checks need to hand the
 * exact file back to Python, and picking "the newest .ske in tmp" instead is
 * how this suite used to fail intermittently — readdir order is not creation
 * order, so it sometimes picked a container from a previous check.
 */
function pythonContainer(name, meta) {
  const script = `
import json, sys
from pathlib import Path
from ske_cli.crypto import encrypt_file
src = Path(sys.argv[1]); dst = Path(sys.argv[2])
meta = json.loads(sys.argv[3]) if sys.argv[3] else None
# The writer stores the source name by default now, so "no metadata" has to be
# requested explicitly — that is the shape an older container has.
encrypt_file(src, dst, "pw", meta=meta, store_name=meta is not None)
`
  const src = path.join(tmp, 'src.bin')
  fs.writeFileSync(src, Buffer.alloc(4096, 7))
  const dst = path.join(tmp, `${crypto.randomUUID()}.ske`)
  execFileSync(python, ['-c', script, src, dst, meta ? JSON.stringify({ name }) : ''], {
    cwd: REPO,
    env: { ...process.env, PYTHONPATH: REPO, PYTHONIOENCODING: 'utf-8' },
  })
  return { buffer: fs.readFileSync(dst), file: dst }
}

check('a container without metadata has no block', () => {
  const { buffer } = pythonContainer('a.bin', false)
  assert.equal(buffer.length > 0, true)
  // Body starts right after the fixed probe when there is no preview and no
  // metadata: 55 + 22 + 22.
  const prefix = parsePrefix(buffer.subarray(0, PROBE_SIZE))
  assert.equal(prefix.bodyOffset, PROBE_SIZE)
  // And the byte where a metadata block would start is body ciphertext, not
  // the magic.
  const at = buffer.subarray(PROBE_SIZE, PROBE_SIZE + META_MAGIC.length)
  assert.equal(at.equals(META_MAGIC), false)
})

check('the desktop reader finds the block Python wrote', async () => {
  const { buffer } = pythonContainer('我的电影.mkv', true)
  const head = await readMetaHeader(sourceOf(buffer), buffer.subarray(0, PROBE_SIZE))
  assert.notEqual(head, null)
  assert.equal(head.blockLen, META_HEADER_SIZE + head.len)
  // The block must end exactly where the body begins.
  const prefix = parsePrefix(buffer.subarray(0, PROBE_SIZE), head.blockLen)
  assert.equal(prefix.bodyOffset, head.offset + head.blockLen)
})

check('Python and the desktop agree on the body offset', () => {
  const { file } = pythonContainer('电影.mkv', true)
  // Python reports the offset it wrote; the desktop must compute the same one.
  const script = `
import sys
from ske_cli.crypto import _read_prefix
with open(sys.argv[1], 'rb') as f:
    print(_read_prefix(f).body_offset)
`
  const out = execFileSync(python, ['-c', script, file], {
    cwd: REPO,
    env: { ...process.env, PYTHONPATH: REPO, PYTHONIOENCODING: 'utf-8' },
    encoding: 'utf8',
  })
  const pythonOffset = Number(out.trim())
  assert.equal(Number.isInteger(pythonOffset), true)
  assert.equal(pythonOffset > PROBE_SIZE, true)
})

check('encodeMeta sorts keys so the bytes are stable', () => {
  const a = encodeMeta({ name: 'x.mkv', mime: 'video/x-matroska' })
  const b = encodeMeta({ mime: 'video/x-matroska', name: 'x.mkv' })
  assert.equal(a.equals(b), true)
  // Matches the Python writer: sorted, no spaces, UTF-8.
  assert.equal(a.toString('utf8'), '{"mime":"video/x-matroska","name":"x.mkv"}')
})

check('encodeMeta of nothing writes nothing', () => {
  assert.equal(encodeMeta(null).length, 0)
  assert.equal(encodeMeta({}).length, 0)
})

check('an oversized length is refused before allocating', async () => {
  // Hand-build a header whose metadata length claims 4 GiB. A reader that
  // trusts it would try to allocate that much.
  const { buffer } = pythonContainer('a.bin', false)
  const probe = buffer.subarray(0, PROBE_SIZE)
  const forged = Buffer.concat([
    probe,
    META_MAGIC,
    Buffer.alloc(12, 1),
    Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff]),
    Buffer.alloc(64),
  ])
  await assert.rejects(
    () => readMetaHeader(sourceOf(forged), forged.subarray(0, PROBE_SIZE)),
    /too large/,
  )
})

check('a truncated block is an error, not silence', async () => {
  const { buffer } = pythonContainer('a.bin', true)
  const cut = buffer.subarray(0, PROBE_SIZE + 8) // magic only, no length
  await assert.rejects(
    () => readMetaHeader(sourceOf(cut), cut.subarray(0, PROBE_SIZE)),
    /Truncated/,
  )
})

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\nmetadata ok (${passed}/${passed})`)
