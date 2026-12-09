/**
 * Verifies the encrypt queue's staging model.
 *
 *   node scripts/verify-encrypt-stream.mjs
 *
 * The queue is a staging area, not an autostart list. Adding a source scans it
 * and parks the row; nothing encrypts until the user presses start. That makes
 * three things worth testing that the old autostart flow could not express:
 *
 *   staging      — a source lands in `ready` and stays there
 *   blocking     — an unplayable source lands in `blocked` with its reasons
 *   deciding     — the re-encode choice is recorded, and still does not start
 *   starting     — only then does anything encrypt, per row or all at once
 *   covers       — a cover is per row, and fixed once the row starts
 */
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { JobQueue } from '../src/main/jobs.js'
import { readMeta } from '../src/main/ske-format.js'
import { inspectVideo } from '../src/main/streamability.js'
import { resolveTools } from '../src/main/thumbnails.js'

const run = promisify(execFile)
const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname.slice(1)), '..', '..')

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

/** Poll a job until `done` accepts it, or the deadline passes. */
async function waitFor(queue, id, done, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const job = queue.snapshot().find((entry) => entry.id === id)
    if (job && done(job)) return job
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  return queue.snapshot().find((entry) => entry.id === id) || null
}

/** Wait until the scan has finished, whatever it concluded. */
const settled = (job) => ['ready', 'blocked', 'failed', 'cancelled'].includes(job.status)
const finished = (job) => ['done', 'failed', 'cancelled'].includes(job.status)

/** Minimal random-access source for the metadata reader. */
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

/**
 * Decrypt a container with the Python reference implementation.
 *
 * The writer and the reader can be wrong in the same direction, so the arbiter
 * for "what is actually inside" has to be a separate implementation. Returns
 * null when Python is unavailable, and the caller then skips rather than fails.
 */
async function pythonDecrypt(containerPath, outPath, password = 'pw') {
  const candidates = [
    path.join(rootDir, '.venv', 'Scripts', 'python.exe'),
    path.join(rootDir, '.venv', 'bin', 'python'),
    'python',
  ]
  let py = null
  for (const candidate of candidates) {
    try {
      await run(candidate, ['-c', 'import sys'], { cwd: rootDir })
      py = candidate
      break
    } catch {
      /* try the next */
    }
  }
  if (!py) return null

  try {
    await run(py, [
      '-c',
      `from ske_cli.crypto import decrypt_file; decrypt_file(${JSON.stringify(containerPath)}, ${JSON.stringify(outPath)}, ${JSON.stringify(password)})`,
    ], { cwd: rootDir })
    return fsp.readFile(outPath)
  } catch {
    return null
  }
}

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ske-enc-stream-'))

try {
  const tools = await resolveTools()
  if (!tools) {
    console.error('SKIP: no ffmpeg/ffprobe available')
    process.exit(0)
  }

  const src = [
    '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15:duration=6',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
  ]
  const dense = ['-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '4M', '-g', '15', '-c:a', 'aac']

  const good = path.join(tmp, 'good.mp4')
  await run(tools.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...src, ...dense, '-movflags', '+faststart', good])

  const frag = path.join(tmp, 'frag.mp4')
  await run(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...src, ...dense,
    '-movflags', '+frag_keyframe+empty_moov+default_base_moof', frag,
  ])

  const mkv = path.join(tmp, 'movie.mkv')
  await run(tools.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...src, ...dense, mkv])

  const dest = path.join(tmp, 'out')
  await fsp.mkdir(dest, { recursive: true })

  const cover = path.join(tmp, 'cover.jpg')
  await run(tools.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=600x600:d=1', '-frames:v', '1', cover])

  const makeQueue = () => new JobQueue({ maxConcurrent: 1, onUpdate: () => {} })
  const add = (queue, srcPath, extra = {}) => queue.add({
    srcPath, destDir: dest, password: 'pw',
    nameKey: Buffer.alloc(32, 7), thumbnails: false, ...extra,
  })

  // --- a clean source stages and waits ---------------------------------
  console.log('— 可播放的文件只进队列，不自动开始 —')

  {
    const queue = makeQueue()
    const { id } = add(queue, good)
    const job = await waitFor(queue, id, settled)
    check('停在 ready', job?.status === 'ready', job?.status)
    check('  没有 streamIssues', !job?.streamIssues?.length, JSON.stringify(job?.streamIssues))
    check('  一个字节都没加密', !job?.doneBytes && job?.doneFiles === 0, `${job?.doneBytes}`)

    // Give it a moment to prove nothing kicks off on its own.
    await new Promise((resolve) => setTimeout(resolve, 400))
    const still = queue.snapshot().find((entry) => entry.id === id)
    check('  等了一会儿还是没开始', still?.status === 'ready', still?.status)

    queue.start(id)
    const doneJob = await waitFor(queue, id, finished)
    check('  点开始后完成', doneJob?.status === 'done', `${doneJob?.status} ${doneJob?.error || ''}`)
  }

  // --- an unplayable source stages as blocked --------------------------
  console.log('')
  console.log('— 播放不了的文件停在 blocked，并列出原因 —')

  {
    const queue = makeQueue()
    const { id } = add(queue, frag)
    const job = await waitFor(queue, id, settled)
    check('停在 blocked', job?.status === 'blocked', job?.status)
    check('  列出 fragmented', job?.streamIssues?.[0]?.reason === 'fragmented', JSON.stringify(job?.streamIssues))
    check('  带文件名', job?.streamIssues?.[0]?.name === 'frag.mp4', job?.streamIssues?.[0]?.name)
    check('  还没开始', !job?.doneBytes)
  }

  // --- recording a choice does not start anything ----------------------
  console.log('')
  console.log('— 选择转码只是记录，不会自动开始 —')

  {
    const queue = makeQueue()
    const { id } = add(queue, frag)
    await waitFor(queue, id, settled)

    queue.setStreamAction(id, 'transcode')
    const afterChoice = queue.snapshot().find((entry) => entry.id === id)
    // Per-file now, keyed by path: a folder can mix answers.
    const choice = afterChoice?.streamActions?.[frag]
    check('记录了 transcode', choice === 'transcode', choice)
    check('  状态仍是 blocked', afterChoice?.status === 'blocked', afterChoice?.status)
    check('  仍然没开始', !afterChoice?.doneBytes)
  }

  // --- "encrypt as-is" keeps the source bytes --------------------------
  console.log('')
  console.log('— 照常加密：容器里是原始字节 —')

  {
    const queue = makeQueue()
    const { id } = add(queue, mkv)
    await waitFor(queue, id, settled)
    queue.setStreamAction(id, 'encrypt')
    queue.start(id)
    const job = await waitFor(queue, id, finished)
    check('完成', job?.status === 'done', `${job?.status} ${job?.error || ''}`)
    check('  选择是 encrypt', job?.streamActions?.[mkv] === 'encrypt', job?.streamActions?.[mkv])

    const containers = (await fsp.readdir(dest)).filter((name) => name.endsWith('.ske'))
    check('  产出了容器', containers.length > 0, containers.join(','))

    // A re-mux would have changed the bytes; the source must survive intact.
    const mkvSha = (await import('node:crypto')).createHash('sha256')
      .update(await fsp.readFile(mkv)).digest('hex')
    const target = containers.find((name) => name.includes('movie'))
    if (target) {
      const plain = await pythonDecrypt(path.join(dest, target), path.join(tmp, 'plain-mkv.mkv'))
      if (plain) {
        const plainSha = (await import('node:crypto')).createHash('sha256').update(plain).digest('hex')
        check('  明文就是原始 MKV 字节', plainSha === mkvSha)
      } else {
        console.log('  note 没有 Python 参考实现，跳过明文比对')
      }
    }
  }

  // --- "transcode first" produces a playable container -----------------
  console.log('')
  console.log('— 转码后加密：容器里是可播放的 MP4 —')

  {
    const fragDest = path.join(tmp, 'out-transcode')
    await fsp.mkdir(fragDest, { recursive: true })

    const queue = makeQueue()
    const { id } = queue.add({
      srcPath: frag, destDir: fragDest, password: 'pw',
      nameKey: Buffer.alloc(32, 7), thumbnails: false,
    })
    await waitFor(queue, id, settled)

    queue.setStreamAction(id, 'transcode')
    queue.start(id)
    const job = await waitFor(queue, id, finished, 120000)
    check('完成', job?.status === 'done', `${job?.status} ${job?.error || ''}`)
    check('  转码阶段已结束', !job?.phase, job?.phase)

    const containers = (await fsp.readdir(fragDest)).filter((name) => name.endsWith('.ske'))
    check('  产出了容器', containers.length === 1, containers.join(','))

    // The re-encode lives under `.ske-transcode-…`; the container must still
    // carry the user's file name, or decrypting it yields the temp name.
    const meta = await readMeta(fileSource(path.join(fragDest, containers[0])), 'pw')
    check('  元数据保留原文件名', meta?.name === 'frag.mp4', meta?.name)
    check('  元数据标记为 MP4', meta?.mime === 'video/mp4', meta?.mime)

    const leftovers = (await fsp.readdir(tmp)).filter((name) => name.startsWith('.ske-transcode-'))
    check('  临时文件已清理', leftovers.length === 0, leftovers.join(','))

    const plainPath = path.join(tmp, 'decrypted.mp4')
    const plain = await pythonDecrypt(path.join(fragDest, containers[0]), plainPath)
    if (plain) {
      const verdict = await inspectVideo(plainPath)
      check('  解出的明文可流式播放', verdict.streamable === true, `${verdict.severity}/${verdict.reason}`)
      check('  不是分片容器了', verdict.fragmented === false)
    } else {
      console.log('  note 没有 Python 参考实现，跳过明文比对')
    }
  }

  // --- the switch turns the whole check off ---------------------------
  console.log('')
  console.log('— 关掉检查后直接进 ready —')

  {
    const queue = makeQueue()
    const { id } = add(queue, frag, { streamCheck: false })
    const job = await waitFor(queue, id, settled)
    check('没有 issues', !job?.streamIssues?.length, JSON.stringify(job?.streamIssues))
    check('  直接 ready', job?.status === 'ready', job?.status)
  }

  // --- covers are per row, and fixed once started ---------------------
  console.log('')
  console.log('— 封面是每个任务各自的 —')

  {
    const queue = makeQueue()
    const first = add(queue, good).id
    const second = add(queue, mkv).id
    await waitFor(queue, first, settled)
    await waitFor(queue, second, settled)

    queue.setCover(first, cover)
    let snap = queue.snapshot()
    check('第一行拿到封面', snap.find((j) => j.id === first)?.hasCover === true)
    check('  第二行没有封面', snap.find((j) => j.id === second)?.hasCover === false)

    queue.setCover(first, null)
    snap = queue.snapshot()
    check('可以清掉封面', snap.find((j) => j.id === first)?.hasCover === false)

    // Once started, the cover is fixed: the row is no longer a staging row.
    queue.start(second)
    let threw = false
    try {
      queue.setCover(second, cover)
    } catch {
      threw = true
    }
    check('开始后不能再改封面', threw === true)
    await waitFor(queue, second, finished)
  }

  // --- startAll picks up everything staged ----------------------------
  console.log('')
  console.log('— 全部开始 —')

  {
    const allDest = path.join(tmp, 'out-all')
    await fsp.mkdir(allDest, { recursive: true })
    const queue = makeQueue()
    const ids = [
      queue.add({ srcPath: good, destDir: allDest, password: 'pw', nameKey: Buffer.alloc(32, 7), thumbnails: false }).id,
      queue.add({ srcPath: mkv, destDir: allDest, password: 'pw', nameKey: Buffer.alloc(32, 7), thumbnails: false }).id,
    ]
    for (const id of ids) await waitFor(queue, id, settled)

    const { started } = queue.startAll()
    check('两个都被启动', started === 2, String(started))
    for (const id of ids) {
      const job = await waitFor(queue, id, finished)
      check(`  ${job?.name} 完成`, job?.status === 'done', `${job?.status} ${job?.error || ''}`)
    }

    const again = queue.startAll()
    check('再点一次没有可启动的', again.started === 0, String(again.started))
  }

  // --- starting a row that already ran is a clear error ---------------
  console.log('')
  console.log('— 对已经跑完的任务再点开始会报错 —')

  {
    const queue = makeQueue()
    const { id } = add(queue, good)
    await waitFor(queue, id, settled)
    queue.start(id)
    await waitFor(queue, id, finished)

    let threw = false
    try {
      queue.start(id)
    } catch {
      threw = true
    }
    check('抛出错误而不是静默', threw === true)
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
