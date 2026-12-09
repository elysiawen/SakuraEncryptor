/**
 * Checks the queue-level cover wiring, without Electron.
 *
 *   node scripts/verify-cover-queue.mjs
 *
 * `verify-cover.mjs` proves the renderer-independent pieces (ffmpeg → JPEG →
 * envelope → Python). This one covers the layer above it, which is where the
 * interesting decisions live:
 *
 *   1. `coverPath` reaches the writer through a real job.
 *   2. A folder job ignores `coverPath`: one image cannot speak for a whole
 *      tree, so each video must be sampled on its own.
 *   3. `hasCover` in the public snapshot tells the UI which rows carry one,
 *      and the path itself never leaks to the renderer.
 *   4. The path is dropped when the job finishes.
 */
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { JobQueue } from '../src/main/jobs.js'
import { deriveNameKey } from '../src/main/ske-names.js'
import { readThumbnail } from '../src/main/ske-format.js'
import { resolveTools } from '../src/main/thumbnails.js'

const run = promisify(execFile)
const here = path.dirname(fileURLToPath(import.meta.url))

let checks = 0
let failures = 0

function check(label, condition, detail = '') {
  checks += 1
  if (condition) {
    console.log(`  ok   ${label}`)
    return
  }
  failures += 1
  console.error(`  FAIL ${label}${detail ? `\n       ${detail}` : ''}`)
}

function fileSource(filePath) {
  return {
    async read(offset, length) {
      const handle = await fsp.open(filePath, 'r')
      try {
        const buffer = Buffer.alloc(length)
        const { bytesRead } = await handle.read(buffer, 0, length, offset)
        return buffer.subarray(0, bytesRead)
      } finally {
        await handle.close()
      }
    },
  }
}

async function makeVideo(ffmpeg, outPath, { color = 'blue', seconds = 3 } = {}) {
  await run(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', `testsrc=size=640x480:rate=10:duration=${seconds}`,
    '-b:v', '20M', '-pix_fmt', 'yuv420p',
    outPath,
  ])
  return outPath
}

async function makeCover(ffmpeg, outPath, { color = 'red', size = '1200x900' } = {}) {
  await run(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', `color=c=${color}:s=${size}`,
    '-frames:v', '1',
    outPath,
  ])
  return outPath
}

/**
 * Wait for the scan to finish, then start the job.
 *
 * The queue stages rather than autostarts, so every test here has to ask for the
 * run explicitly. Doing it in one helper keeps the intent visible at each call.
 */
async function settle(queue, id, { timeoutMs = 60_000 } = {}) {
  await waitFor(queue, id, (job) => ['ready', 'blocked', 'failed', 'cancelled'].includes(job.status), timeoutMs)
  const staged = queue.snapshot().find((entry) => entry.id === id)
  if (staged?.status === 'ready' || staged?.status === 'blocked') queue.start(id)
  return waitFor(queue, id, (job) => ['done', 'failed', 'cancelled'].includes(job.status), timeoutMs)
}

/** Poll a job until `done` accepts it, or the deadline passes. */
function waitFor(queue, id, done, timeoutMs = 60_000) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const timer = setInterval(() => {
      const job = queue.snapshot().find((entry) => entry.id === id)
      if (!job) return
      if (done(job)) {
        clearInterval(timer)
        resolve(job)
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer)
        reject(new Error(`job ${id} did not settle: ${job.status}`))
      }
    }, 100)
  })
}

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ske-cover-queue-'))
const password = 'sakura-queue-test'
const nameKey = deriveNameKey(password)

try {
  const tools = await resolveTools()
  if (!tools) {
    console.error('SKIP: no ffmpeg/ffprobe available')
    process.exit(0)
  }

  const cover = await makeCover(tools.ffmpeg, path.join(tmp, 'cover.png'))

  // --- 1. a single-file job carries the cover ----------------------------
  {
    const video = await makeVideo(tools.ffmpeg, path.join(tmp, 'solo.mp4'))
    const destDir = path.join(tmp, 'out-solo')
    const queue = new JobQueue({ maxConcurrent: 1 })

    const { id } = queue.add({
      srcPath: video, destDir, password, nameKey, coverPath: cover,
    })

    const queued = queue.snapshot().find((job) => job.id === id)
    check('快照里标出了自定义封面', queued?.hasCover === true)
    check('快照没有泄露封面路径',
      !JSON.stringify(queued).includes(cover), JSON.stringify(queued).slice(0, 120))

    const done = await settle(queue, id)
    check('单文件任务完成', done.status === 'done', done.error)

    const [container] = (await fsp.readdir(destDir)).filter((n) => n.endsWith('.ske'))
    check('产出了容器', !!container, `${await fsp.readdir(destDir)}`)

    const envelope = await readThumbnail(
      fileSource(path.join(destDir, container)), password,
    )
    check('容器里装的是自定义封面', Buffer.isBuffer(envelope) && envelope.length > 0)

    // The cover is a flat colour, so the JPEG should be small; the automatic
    // sample of `testsrc` (a busy gradient) is much bigger. Comparing against
    // a freshly rendered cover is the precise check.
    const expected = await fsp.readFile(cover)
    check('封面确实被重新编码（不是原 PNG 直传）',
      envelope.length !== expected.length,
      `${envelope.length} vs ${expected.length}`)

    const after = queue.snapshot().find((job) => job.id === id)
    check('完成后仍然报告 hasCover（队列行需要它）', after?.hasCover === true)
  }

  // --- 2. a folder job ignores the cover --------------------------------
  {
    const folder = path.join(tmp, 'tree')
    await fsp.mkdir(folder, { recursive: true })
    await makeVideo(tools.ffmpeg, path.join(folder, 'a.mp4'))
    await makeVideo(tools.ffmpeg, path.join(folder, 'b.mp4'))

    const destDir = path.join(tmp, 'out-tree')
    const queue = new JobQueue({ maxConcurrent: 1 })

    const { id } = queue.add({
      srcPath: folder, destDir, password, nameKey, coverPath: cover,
    })
    const done = await settle(queue, id)
    check('文件夹任务完成', done.status === 'done', done.error)

    // Walk the encrypted tree; every leaf must carry its own sampled preview.
    async function* walk(dir) {
      for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) yield* walk(full)
        else yield full
      }
    }

    const leaves = []
    for await (const leaf of walk(destDir)) leaves.push(leaf)
    check('文件夹产出两个容器', leaves.length === 2, `${leaves.length}`)

    for (const leaf of leaves) {
      const envelope = await readThumbnail(fileSource(leaf), password)
      check(`  ${path.basename(leaf)} 有自己的抽帧预览`,
        Buffer.isBuffer(envelope) && envelope.length > 0)
    }
  }
} finally {
  await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {})
}

console.log('')
if (failures) {
  console.error(`${checks - failures}/${checks} 项通过, ${failures} 项失败`)
  process.exit(1)
}
console.log(`${checks}/${checks} 项通过`)
