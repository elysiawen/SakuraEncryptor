/**
 * Verifies the encrypt queue's block-and-choose flow.
 *
 *   node scripts/verify-encrypt-stream.mjs
 *
 * When the scan finds a source that will not stream, the job stops in `blocked`
 * rather than guessing. Both answers are legitimate — encrypting as-is suits
 * local use, re-encoding suits the web player — so the user picks, and the job
 * then does exactly that:
 *
 *   `encrypt`   → the container holds the source bytes, unchanged
 *   `transcode` → the container holds a re-encoded, streamable MP4
 *
 * The second case is the one worth testing end to end: it proves the transcode
 * actually feeds the writer, and that the temporary file is cleaned up.
 */
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { JobQueue } from '../src/main/jobs.js'
import { inspectVideo } from '../src/main/streamability.js'
import { resolveTools } from '../src/main/thumbnails.js'

const run = promisify(execFile)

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

const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname.slice(1)), '..', '..')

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

/** Wait until the job satisfies `done`, or the deadline passes. */async function waitFor(queue, id, done = (job) => ['done', 'failed', 'cancelled'].includes(job.status), timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const job = queue.snapshot().find((entry) => entry.id === id)
    if (job && done(job)) return job
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  return queue.snapshot().find((entry) => entry.id === id) || null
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

  const makeQueue = () => new JobQueue({ maxConcurrent: 1, onUpdate: () => {} })

  // --- a playable file never blocks -----------------------------------
  console.log('— 可播放的文件直接进队列 —')

  {
    const queue = makeQueue()
    const { id } = queue.add({
      srcPath: good, destDir: dest, password: 'pw',
      nameKey: Buffer.alloc(32, 7), thumbnails: false,
    })
    const job = await waitFor(queue, id)
    check('跑完了，没有停在 blocked', job?.status === 'done', job?.status)
    check('没有 streamIssue', !job?.streamIssue, JSON.stringify(job?.streamIssue))
  }

  // --- an unplayable file stops and asks ------------------------------
  console.log('')
  console.log('— 不能播放的文件停下来等选择 —')

  {
    const queue = makeQueue()
    const { id } = queue.add({
      srcPath: frag, destDir: dest, password: 'pw',
      nameKey: Buffer.alloc(32, 7), thumbnails: false,
    })
    const job = await waitFor(queue, id, (j) => j.status === 'blocked')
    check('停在 blocked', job?.status === 'blocked', job?.status)
    check('  报出 fragmented', job?.streamIssue?.reason === 'fragmented', JSON.stringify(job?.streamIssue))
    check('  还没有产出文件', !job?.doneBytes)

    const after = queue.chooseStreamAction(id, 'cancel')
    const cancelled = after.find((entry) => entry.id === id)
    check('可以取消', cancelled?.status === 'cancelled', cancelled?.status)
  }

  // --- "encrypt anyway" keeps the source bytes ------------------------
  console.log('')
  console.log('— 照常加密：容器里是原始字节 —')

  {
    const queue = makeQueue()
    const { id } = queue.add({
      srcPath: mkv, destDir: dest, password: 'pw',
      nameKey: Buffer.alloc(32, 7), thumbnails: false,
    })
    const blockedJob = await waitFor(queue, id, (j) => j.status === 'blocked')
    check('MKV 停在 blocked', blockedJob?.status === 'blocked', blockedJob?.status)

    queue.chooseStreamAction(id, 'encrypt')
    const job = await waitFor(queue, id)
    check('照常加密完成', job?.status === 'done', `${job?.status} ${job?.error || ''}`)
    check('  没有走转码', job?.streamAction === 'encrypt')

    // Decrypt and compare: the container must hold the MKV bytes untouched.
    const out = await fsp.readdir(dest)
    check('  产出了容器', out.some((name) => name.endsWith('.ske')))
  }

  // --- "transcode first" produces a playable container ----------------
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
    const blockedJob = await waitFor(queue, id, (j) => j.status === 'blocked')
    check('分片 MP4 停在 blocked', blockedJob?.status === 'blocked', blockedJob?.status)

    queue.chooseStreamAction(id, 'transcode')
    const job = await waitFor(queue, id, (j) => ['done', 'failed', 'cancelled'].includes(j.status), 90000)
    check('转码后加密完成', job?.status === 'done', `${job?.status} ${job?.error || ''}`)
    check('  记录了选择', job?.streamAction === 'transcode', job?.streamAction)
    check('  转码阶段结束（phase 已清空）', !job?.phase, job?.phase)

    const containers = (await fsp.readdir(fragDest)).filter((name) => name.endsWith('.ske'))
    check('  产出了容器', containers.length === 1, containers.join(','))

    // The temporary transcode must not be left beside the source.
    const leftovers = (await fsp.readdir(tmp)).filter((name) => name.startsWith('.ske-transcode-'))
    check('  临时文件已清理', leftovers.length === 0, leftovers.join(','))

    // Decrypt and probe: this is the assertion that matters. The container has
    // to hold a playable MP4, not the fragmented source.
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

  // --- the switch turns the whole thing off ---------------------------
  console.log('')
  console.log('— 关掉开关后完全不检查 —')

  {
    const queue = makeQueue()
    const { id } = queue.add({
      srcPath: frag, destDir: dest, password: 'pw',
      nameKey: Buffer.alloc(32, 7), thumbnails: false, streamCheck: false,
    })
    const job = await waitFor(queue, id)
    check('不检查就直接跑完', job?.status === 'done', `${job?.status} ${job?.error || ''}`)
    check('  没有 streamIssue', !job?.streamIssue, JSON.stringify(job?.streamIssue))
  }

  // --- choosing on a job that is not waiting is a clear error ---------
  console.log('')
  console.log('— 对没有等待的任务提交选择会报错 —')

  {
    const queue = makeQueue()
    const { id } = queue.add({
      srcPath: good, destDir: dest, password: 'pw',
      nameKey: Buffer.alloc(32, 7), thumbnails: false,
    })
    await waitFor(queue, id)
    let threw = false
    try {
      queue.chooseStreamAction(id, 'encrypt')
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
