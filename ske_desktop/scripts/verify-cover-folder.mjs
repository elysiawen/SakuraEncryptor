/**
 * Verifies per-file covers inside a folder job.
 *
 *   node scripts/verify-cover-folder.mjs
 *
 * A folder holds unrelated files, so one image for the batch would be wrong.
 * Each coverable file keeps its own choice and falls back to the automatic
 * sample when it has none. This checks that:
 *
 *   listing   — a folder exposes its coverable files, with names relative to it
 *   setting   — one file can be given a cover without touching its neighbours
 *   clearing  — a file can go back to the automatic sample
 *   writing   — the container actually carries the chosen image
 *   guard     — a path outside the job, or a started job, is rejected
 */
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { JobQueue } from '../src/main/jobs.js'
import { deriveNameKey } from '../src/main/ske-names.js'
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

function waitFor(queue, id, done, timeoutMs = 90000) {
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
    }, 80)
  })
}

const staged = (job) => ['ready', 'blocked', 'failed', 'cancelled'].includes(job.status)

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ske-cover-folder-'))
const password = 'sakura-folder-cover'

try {
  const tools = await resolveTools()
  if (!tools) {
    console.error('SKIP: no ffmpeg/ffprobe available')
    process.exit(0)
  }

  const srcDir = path.join(tmp, 'batch')
  await fsp.mkdir(path.join(srcDir, 'sub'), { recursive: true })
  const destDir = path.join(tmp, 'out')
  await fsp.mkdir(destDir, { recursive: true })

  // Deliberately noisy and longer than the cover threshold: the sampler refuses
  // to spend more than a quarter of the payload on a preview, so a tiny fixture
  // would be skipped and the comparison below would prove nothing.
  const video = (out) => run(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=640x480:rate=25:duration=10',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=10',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-g', '25', '-c:a', 'aac',
    '-movflags', '+faststart', out,
  ])

  await video(path.join(srcDir, 'a.mp4'))
  await video(path.join(srcDir, 'b.mp4'))
  await video(path.join(srcDir, 'sub', 'c.mp4'))
  // Neither of these can carry a cover: a document has no preview at all, and a
  // still image is already its own. Both must stay out of the list.
  await fsp.writeFile(path.join(srcDir, 'notes.txt'), 'hello')
  await run(tools.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'color=c=green:s=300x300:d=1', '-frames:v', '1', path.join(srcDir, 'still.png')])

  const coverA = path.join(tmp, 'red.png')
  const coverB = path.join(tmp, 'blue.png')
  await run(tools.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=600x600:d=1', '-frames:v', '1', coverA])
  await run(tools.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=600x600:d=1', '-frames:v', '1', coverB])

  const queue = new JobQueue({ maxConcurrent: 1, onUpdate: () => {} })
  const { id } = queue.add({
    srcPath: srcDir, destDir, password,
    nameKey: deriveNameKey(password), thumbnails: true,
  })
  await waitFor(queue, id, staged)

  // --- listing --------------------------------------------------------
  console.log('— 文件夹列出可设封面的文件 —')

  let job = queue.snapshot().find((entry) => entry.id === id)
  check('任务已暂存', job?.status === 'ready' || job?.status === 'blocked', job?.status)
  check('列出 3 个可设封面的文件', job?.coverables?.length === 3, String(job?.coverables?.length))

  const names = (job.coverables || []).map((file) => file.name).sort()
  check('  名字相对于文件夹', names.join(',') === 'a.mp4,b.mp4,sub\\c.mp4' || names.join(',') === 'a.mp4,b.mp4,sub/c.mp4', names.join(','))
  check('  txt 不在列表里', !names.some((name) => name.endsWith('.txt')))
  check('  图片不在列表里（只有视频能选封面）', !names.some((name) => name.endsWith('.png')))
  check('  初始都没有封面', (job.coverables || []).every((file) => !file.hasCover))

  // --- setting one file does not touch the others ---------------------
  console.log('')
  console.log('— 给其中一个文件设封面，不影响别的 —')

  const targetA = job.coverables.find((file) => file.name.endsWith('a.mp4'))
  queue.setCover(id, coverA, targetA.src)

  job = queue.snapshot().find((entry) => entry.id === id)
  check('a.mp4 有封面了', job.coverables.find((f) => f.name.endsWith('a.mp4'))?.hasCover === true)
  check('  b.mp4 仍然没有', job.coverables.find((f) => f.name.endsWith('b.mp4'))?.hasCover === false)
  check('  快照没有泄露封面路径',
    !JSON.stringify(job).includes(coverA), JSON.stringify(job).slice(0, 160))

  // --- a second file gets its own ------------------------------------
  const targetB = job.coverables.find((file) => file.name.endsWith('b.mp4'))
  queue.setCover(id, coverB, targetB.src)
  job = queue.snapshot().find((entry) => entry.id === id)
  check('两个文件各有一张', job.coverables.filter((f) => f.hasCover).length === 2)

  // --- clearing -------------------------------------------------------
  queue.setCover(id, null, targetB.src)
  job = queue.snapshot().find((entry) => entry.id === id)
  check('可以清掉单个文件的封面', job.coverables.find((f) => f.name.endsWith('b.mp4'))?.hasCover === false)
  check('  a.mp4 不受影响', job.coverables.find((f) => f.name.endsWith('a.mp4'))?.hasCover === true)

  // --- guards ---------------------------------------------------------
  console.log('')
  console.log('— 拒绝不合理的请求 —')

  let threw = false
  try {
    queue.setCover(id, coverB, path.join(tmp, 'not-in-job.mp4'))
  } catch {
    threw = true
  }
  check('任务外的路径被拒绝', threw === true)

  // --- only video offers a cover ---------------------------------------
  console.log('')
  console.log('— 只有视频能选封面 —')

  {
    const single = path.join(tmp, 'singles')
    await fsp.mkdir(single, { recursive: true })
    const cases = [
      { name: 'v.mp4', coverable: true },
      { name: 'p.jpg', coverable: false },
      { name: 'a.zip', coverable: false },
      { name: 's.srt', coverable: false },
    ]
    await run(tools.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15:duration=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', path.join(single, 'v.mp4')])
    await run(tools.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=800x600:d=1', '-frames:v', '1', path.join(single, 'p.jpg')])
    await fsp.writeFile(path.join(single, 'a.zip'), 'PK\x03\x04fake')
    await fsp.writeFile(path.join(single, 's.srt'), '1\n00:00:01,000 --> 00:00:02,000\nhi\n')

    const q2 = new JobQueue({ maxConcurrent: 1, onUpdate: () => {} })
    const pending = cases.map((entry) => ({
      ...entry,
      id: q2.add({
        srcPath: path.join(single, entry.name), destDir, password,
        nameKey: deriveNameKey(password), thumbnails: true,
      }).id,
    }))
    for (const entry of pending) await waitFor(q2, entry.id, staged)

    for (const entry of pending) {
      const row = q2.snapshot().find((item) => item.id === entry.id)
      check(`${entry.name} coverable=${entry.coverable}`, row?.coverable === entry.coverable, String(row?.coverable))
    }

    // The backend refuses it too, so a stale UI cannot sneak one in.
    const jpg = pending.find((entry) => entry.name === 'p.jpg')
    let refused = false
    try {
      q2.setCover(jpg.id, coverA)
    } catch {
      refused = true
    }
    check('  给图片设封面会被拒绝', refused === true)
  }

  // --- the container really carries the chosen image ------------------
  console.log('')
  console.log('— 容器里装的是各自选的封面 —')

  queue.start(id)
  const done = await waitFor(queue, id, (entry) => ['done', 'failed', 'cancelled'].includes(entry.status), 120000)
  check('任务完成', done?.status === 'done', `${done?.status} ${done?.error || ''}`)
  // 3 videos + notes.txt + still.png: everything encrypts, only videos are
  // coverable.
  check('  五个文件都加密了', done?.doneFiles === 5, String(done?.doneFiles))

  // Decrypt a.mp4 and confirm its stored preview is the red cover, not a frame
  // sampled from the video. The preview lives in the thumbnail envelope.
  const nameKey = deriveNameKey(password)
  const { encryptName } = await import('../src/main/ske-names.js')
  const outRoot = path.join(destDir, encryptName('batch', nameKey))
  const outA = path.join(outRoot, `${encryptName('a.mp4', nameKey)}.ske`)

  const thumbA = await readThumb(outA, password)
  const thumbB = await readThumb(path.join(outRoot, `${encryptName('b.mp4', nameKey)}.ske`), password)

  check('a.mp4 的容器有预览', !!thumbA)
  check('  b.mp4 的容器有预览（自动抽帧）', !!thumbB)
  check('  两张预览不一样（一张自定义、一张抽帧）',
    thumbA && thumbB && thumbA.length !== 0 && !thumbA.equals(thumbB))

  // Once started, the row is no longer a staging row.
  threw = false
  try {
    queue.setCover(id, coverA, targetA.src)
  } catch {
    threw = true
  }
  check('开始后不能再改封面', threw === true)
} finally {
  await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {})
}

/** A file-backed source reader, which is what `readThumbnail` expects. */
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

/** Pull the stored preview bytes out of a container, or null. */
async function readThumb(containerPath, pw) {
  try {
    const { readThumbnail } = await import('../src/main/ske-format.js')
    return await readThumbnail(fileSource(containerPath), pw)
  } catch {
    return null
  }
}

console.log('')
if (failures) {
  console.error(`${checks - failures}/${checks} 项通过, ${failures} 项失败`)
  process.exit(1)
}
console.log(`${checks}/${checks} 项通过`)
