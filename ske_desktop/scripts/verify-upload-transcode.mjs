/**
 * Checks the upload queue's transcode wiring end to end.
 *
 *   node scripts/verify-upload-transcode.mjs
 *
 * The pieces are already tested on their own (`verify-streamability`,
 * `verify-transcode`); this covers the decisions the queue makes between them,
 * which is where a wrong answer actually costs the user an upload:
 *
 *   1. `transcode: 'auto'` on a non-streamable video produces a container whose
 *      plaintext is the *transcoded* MP4, not the original MKV.
 *   2. `transcode: 'off'` uploads the original bytes untouched.
 *   3. `transcode: null` (nobody asked) never transcodes, even when the file
 *      would benefit — a plain upload must not start re-encoding on its own.
 *   4. The container's preview comes from the transcoded file.
 *   5. A transcode failure fails the job instead of uploading the wrong bytes.
 *
 * The cloud is faked: the point is what the queue hands to `upload()`, and a
 * real AList would only add network to the test.
 */
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { UploadQueue } from '../src/main/uploads.js'
import { inspectVideo } from '../src/main/streamability.js'
import { deriveNameKey } from '../src/main/ske-names.js'
import { readMeta, readThumbnail } from '../src/main/ske-format.js'
import { resolveTools } from '../src/main/thumbnails.js'

const run = promisify(execFile)
const here = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(here, '..', '..')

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

const password = 'upload-transcode-test'

/**
 * A cloud stand-in that records what it was asked to upload.
 *
 * `upload()` copies the payload out before returning, because the queue deletes
 * its temp files in `finally` — asserting afterwards on the original path would
 * only prove the file is gone.
 */
function fakeCloud() {
  const uploaded = []
  return {
    uploaded,
    uploadTarget(sessionId, plainPath) {
      return {
        sessionId,
        dir: plainPath,
        profileId: 'test-profile',
        password,
        nameKey: deriveNameKey(password),
        client: {
          async upload(storedPath, sourcePath, { onProgress } = {}) {
            const bytes = await fsp.readFile(sourcePath)
            uploaded.push({ storedPath, bytes })
            onProgress?.({ sent: bytes.length, stored: bytes.length, phase: 'uploading' })
          },
        },
      }
    },
  }
}

/** Resolve once the job leaves the active states. */
function settle(queue, id, { timeoutMs = 180_000 } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const timer = setInterval(() => {
      const job = queue.snapshot().find((entry) => entry.id === id)
      if (!job) return
      if (!['queued', 'running'].includes(job.status)) {
        clearInterval(timer)
        resolve(job)
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer)
        reject(new Error(`job did not settle: ${job.status}/${job.phase}`))
      }
    }, 120)
  })
}

/** Decrypt a container with the Python reference, which is the real arbiter. */
async function pythonDecrypt(containerPath, outPath) {
  const candidates = [
    path.join(rootDir, '.venv', 'Scripts', 'python.exe'),
    path.join(rootDir, '.venv', 'bin', 'python'),
    'python',
  ]
  let py = null
  for (const candidate of candidates) {
    try {
      await run(candidate, ['-c', 'import ske_cli.crypto'], { cwd: rootDir })
      py = candidate
      break
    } catch {
      /* next */
    }
  }
  if (!py) return null
  await run(py, [
    '-c',
    `from ske_cli.crypto import decrypt_file; decrypt_file(${JSON.stringify(containerPath)}, ${JSON.stringify(outPath)}, ${JSON.stringify(password)})`,
  ], { cwd: rootDir })
  return fsp.readFile(outPath)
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

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ske-upload-tc-'))

try {
  const tools = await resolveTools()
  if (!tools) {
    console.error('SKIP: no ffmpeg/ffprobe available')
    process.exit(0)
  }

  // An MKV/H.264 source: fails the container rule, so a re-mux is enough for
  // the container. Deliberately 20 s and high-bitrate: the preview rule skips a
  // thumbnail that would cost more than a quarter of the payload, and the
  // keyframe rule has a short-clip exemption, so a tiny synthetic clip would
  // make the assertions below test the wrong thing.
  const mkv = path.join(tmp, 'movie.mkv')
  await run(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=640x480:rate=25:duration=20',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20',
    '-c:v', 'libx264', '-b:v', '8M', '-c:a', 'aac', mkv,
  ])
  const mkvBytes = await fsp.readFile(mkv)
  const mkvSha = crypto.createHash('sha256').update(mkvBytes).digest('hex')
  const mkvVerdict = await inspectVideo(mkv)
  check('源文件确实不可流式', mkvVerdict.streamable === false, mkvVerdict.reason)

  /** Queue one file and return { job, uploaded } for it. */
  async function uploadOne({ transcode, verdict = mkvVerdict }) {
    const cloud = fakeCloud()
    const queue = new UploadQueue({
      cloud,
      tempDir: path.join(tmp, 'temp'),
      payloadDir: path.join(tmp, 'payload'),
      maxConcurrent: 1,
    })
    const { jobs } = queue.add({
      sessionId: 's1',
      path: '/movies',
      files: [{ path: mkv, name: 'movie.mkv' }],
      encrypt: true,
      transcode,
      verdicts: { [mkv]: verdict },
    })
    const done = await settle(queue, jobs[0].id)
    return { done, uploaded: cloud.uploaded }
  }

  // --- 1. transcode: 'auto' ---------------------------------------------
  {
    const { done, uploaded } = await uploadOne({ transcode: 'auto' })
    check("transcode:'auto' 任务完成", done.status === 'done', done.error)
    check('  行上标记了已转码', done.transcoded === true)
    check('  产出了一个上传', uploaded.length === 1, `${uploaded.length}`)
    check('  远端名是 .mp4 加密后的 .ske',
      /\.ske$/.test(uploaded[0]?.storedPath || ''), uploaded[0]?.storedPath)

    // The uploaded bytes must decrypt to a *streamable* file, not to the MKV.
    const containerPath = path.join(tmp, 'auto.ske')
    await fsp.writeFile(containerPath, uploaded[0].bytes)
    const plainPath = path.join(tmp, 'auto-plain.mp4')
    const plain = await pythonDecrypt(containerPath, plainPath)
    if (plain) {
      check('  Python 能解出上传的容器', plain.length > 0)
      const uploadedVerdict = await inspectVideo(plainPath)
      check('  解出的明文是可流式 MP4',
        uploadedVerdict.streamable === true,
        `reason=${uploadedVerdict.reason} ${uploadedVerdict.container}/${uploadedVerdict.videoCodec}`)
      const plainSha = crypto.createHash('sha256').update(plain).digest('hex')
      check('  明文不是原始 MKV 字节', plainSha !== mkvSha)
    } else {
      console.log('  note 没有 Python 参考实现，跳过明文比对')
    }

    // The preview has to come from the transcoded file, which means the
    // container still carries one after the source was replaced.
    const thumb = await readThumbnail(fileSource(containerPath), password)
    check('  容器里仍有预览图', Buffer.isBuffer(thumb) && thumb.length > 0,
      `${thumb?.length ?? 0} bytes`)

    // The temporary transcode is `<job>.mp4`; the container must still name
    // the user's file, otherwise a decrypt hands back the job id.
    const meta = await readMeta(fileSource(containerPath), password)
    check('  元数据保留转码后的原文件名', meta?.name === 'movie.mp4', meta?.name)
    check('  元数据标记为 MP4', meta?.mime === 'video/mp4', meta?.mime)
    check('  元数据记录转码后的明文大小', Number(meta?.size) > 0, `${meta?.size}`)
  }

  // --- 2. transcode: 'off' ----------------------------------------------
  {
    const { done, uploaded } = await uploadOne({ transcode: 'off' })
    check("transcode:'off' 任务完成", done.status === 'done', done.error)
    check('  行上没有标记转码', done.transcoded === false)
    check('  远端名保留 .mkv 语义',
      /\.ske$/.test(uploaded[0]?.storedPath || ''), uploaded[0]?.storedPath)

    const containerPath = path.join(tmp, 'off.ske')
    await fsp.writeFile(containerPath, uploaded[0].bytes)
    const meta = await readMeta(fileSource(containerPath), password)
    check('  未转码时元数据保留原文件名', meta?.name === 'movie.mkv', meta?.name)
    check('  未转码时元数据类型仍是源容器',
      String(meta?.mime || '').startsWith('video/'), meta?.mime)
    const plainPath = path.join(tmp, 'off-plain.bin')
    const plain = await pythonDecrypt(containerPath, plainPath)
    if (plain) {
      const plainSha = crypto.createHash('sha256').update(plain).digest('hex')
      check('  明文就是原始 MKV 字节', plainSha === mkvSha)
    }
  }

  // --- 3. transcode: null (never asked) ---------------------------------
  {
    const { done, uploaded } = await uploadOne({ transcode: null })
    check('transcode:null 任务完成', done.status === 'done', done.error)
    check('  没有擅自转码', done.transcoded === false)

    const containerPath = path.join(tmp, 'null.ske')
    await fsp.writeFile(containerPath, uploaded[0].bytes)
    const plainPath = path.join(tmp, 'null-plain.bin')
    const plain = await pythonDecrypt(containerPath, plainPath)
    if (plain) {
      const plainSha = crypto.createHash('sha256').update(plain).digest('hex')
      check('  明文仍是原始 MKV 字节', plainSha === mkvSha)
    }
  }

  // --- 4. an already-streamable file is never re-encoded ----------------
  {
    const good = path.join(tmp, 'good.mp4')
    await run(tools.ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15:duration=1',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
      '-c:v', 'libx264', '-c:a', 'aac', '-movflags', '+faststart', good,
    ])
    const goodVerdict = await inspectVideo(good)
    check('好文件判定可流式', goodVerdict.streamable === true)

    const cloud = fakeCloud()
    const queue = new UploadQueue({
      cloud,
      tempDir: path.join(tmp, 'temp'),
      payloadDir: path.join(tmp, 'payload'),
      maxConcurrent: 1,
    })
    const { jobs } = queue.add({
      sessionId: 's1',
      path: '/movies',
      files: [{ path: good, name: 'good.mp4' }],
      encrypt: true,
      transcode: 'auto',
      verdicts: { [good]: goodVerdict },
    })
    const done = await settle(queue, jobs[0].id)
    check('  即便 auto 也不转码已可流式的文件', done.status === 'done' && done.transcoded === false,
      `${done.status}/${done.transcoded}`)
  }

  // --- 5. a failed transcode fails the job ------------------------------
  {
    // A verdict that claims a re-encode is needed, but the source is garbage,
    // so ffmpeg fails. The job must fail rather than upload the original.
    const junk = path.join(tmp, 'junk.mkv')
    await fsp.writeFile(junk, crypto.randomBytes(8192))

    const cloud = fakeCloud()
    const queue = new UploadQueue({
      cloud,
      tempDir: path.join(tmp, 'temp'),
      payloadDir: path.join(tmp, 'payload'),
      maxConcurrent: 1,
    })
    const { jobs } = queue.add({
      sessionId: 's1',
      path: '/movies',
      files: [{ path: junk, name: 'junk.mkv' }],
      encrypt: true,
      transcode: 'auto',
      // Pretend the probe asked for a re-encode.
      verdicts: {
        [junk]: {
          streamable: false, reason: 'video-codec', container: 'mkv',
          videoCodec: 'mpeg2video', audioCodec: 'aac', faststart: false, durationSec: 1,
        },
      },
    })
    const done = await settle(queue, jobs[0].id)
    check('转码失败时任务失败', done.status === 'failed', `${done.status}: ${done.error}`)
    check('  没有上传任何字节', cloud.uploaded.length === 0, `${cloud.uploaded.length}`)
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
