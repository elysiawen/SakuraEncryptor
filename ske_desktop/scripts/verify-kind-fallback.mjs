/**
 * A container whose file name no longer says what it holds.
 *
 * Renaming `movie.mkv` to `movie` is enough to break the old behaviour: the
 * listing derives `kind` from the extension, gets `other`, and refuses to play
 * a perfectly good video. The container stores its own type, so the honest
 * answer is available — it just was not being asked for.
 *
 * These checks pin the two halves of that fix:
 *
 *   - `kindOfMime` maps a stored type to a kind;
 *   - a real container, read through the registry, reports its stored type
 *     even when the name carries no extension at all.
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kind-'))
const python = path.join(REPO, '.venv', 'Scripts', 'python.exe')

/** Encrypt `size` bytes into a container named `name`. */
function container(name, size = 20_000) {
  const src = path.join(tmp, `${crypto.randomUUID()}-${name}`)
  fs.writeFileSync(src, Buffer.alloc(size, 5))
  const dst = path.join(tmp, `${crypto.randomUUID()}.ske`)
  const script = `
import sys
from pathlib import Path
from ske_cli.crypto import encrypt_file
encrypt_file(Path(sys.argv[1]), Path(sys.argv[2]), "pw")
`
  execFileSync(python, ['-c', script, src, dst], {
    cwd: REPO,
    env: { ...process.env, PYTHONPATH: REPO, PYTHONIOENCODING: 'utf-8' },
  })
  return fs.readFileSync(dst)
}

// ── The mapping ───────────────────────────────────────────────────────────
{
  const { kindOfMime, mimeFor } = await import('../src/main/media-router.js')

  // A name with no extension yields no type, which is the whole problem.
  assert.equal(mimeFor('movie'), 'application/octet-stream')
  assert.equal(kindOfMime('application/octet-stream'), 'other')

  // A stored type does answer.
  assert.equal(kindOfMime('video/x-matroska'), 'video')
  assert.equal(kindOfMime('audio/flac'), 'audio')
  assert.equal(kindOfMime('image/jpeg'), 'image')
  assert.equal(kindOfMime('text/plain'), 'other')
  assert.equal(kindOfMime(''), 'other')
  check('kindOfMime maps a stored type to a kind')
}

// ── A real container, read the way the probe reads it ─────────────────────
{
  const { MediaRegistry } = await import('../src/main/media-router.js')
  const { readMeta } = await import('../src/main/ske-format.js')

  // Written as a video, then stored under a name with no extension.
  const bytes = container('real-movie.mkv')
  const file = path.join(tmp, 'nameless')
  fs.writeFileSync(file, bytes)

  const registry = new MediaRegistry()
  const info = await registry.open({ target: file, password: 'pw', name: 'nameless' })
  try {
    const stored = await registry.metadata(info.id)
    assert.ok(stored, 'the block is readable')
    assert.equal(stored.mime, 'video/x-matroska', 'the stored type survives the name')

    const { kindOfMime } = await import('../src/main/media-router.js')
    assert.equal(kindOfMime(stored.mime), 'video', 'and it maps to a playable kind')
  } finally {
    await registry.close(info.id)
  }
  check('a container with no extension still reports its stored type')
}

// ── A container with no metadata keeps its honest "other" ─────────────────
{
  const { MediaRegistry } = await import('../src/main/media-router.js')
  const { kindOfMime } = await import('../src/main/media-router.js')

  // Written with no block: there is nothing to fall back on, and the probe must
  // not invent a kind for it.
  const src = path.join(tmp, `${crypto.randomUUID()}-plain.bin`)
  fs.writeFileSync(src, Buffer.alloc(1000, 3))
  const dst = path.join(tmp, `${crypto.randomUUID()}.ske`)
  const script = `
import sys
from pathlib import Path
from ske_cli.crypto import encrypt_file
encrypt_file(Path(sys.argv[1]), Path(sys.argv[2]), "pw", store_name=False)
`
  execFileSync(python, ['-c', script, src, dst], {
    cwd: REPO,
    env: { ...process.env, PYTHONPATH: REPO, PYTHONIOENCODING: 'utf-8' },
  })
  const file = path.join(tmp, 'nameless-no-meta')
  fs.writeFileSync(file, fs.readFileSync(dst))

  const registry = new MediaRegistry()
  const info = await registry.open({ target: file, password: 'pw', name: 'nameless-no-meta' })
  try {
    const stored = await registry.metadata(info.id)
    assert.equal(stored, null, 'no block means nothing to fall back on')
    assert.equal(kindOfMime(info.mime), 'other', 'and the answer stays honest')
  } finally {
    await registry.close(info.id)
  }
  check('a container without metadata is not guessed at')
}

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\nkind-fallback ok (${passed}/${passed})`)
process.exit(0)
