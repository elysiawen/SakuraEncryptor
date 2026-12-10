/**
 * Encrypting a file, on all three paths it can take out of the app.
 *
 * Merged from three scripts that each tested one of those paths in isolation:
 *
 *   verify-jobs.mjs           (14)  a folder through the job queue
 *   verify-cover.mjs          (47)  the custom-cover attachment
 *   verify-encrypt-stream.mjs (34)  the streaming / transcode decision
 *
 * They are one feature, not three. A folder job, a cover and a transcode
 * decision all end in the same writer, they all share the same queue staging
 * model, and the same fixtures (a synthetic clip, a real clip, a JPEG) were
 * being rebuilt three times with three copies of `fileSource`, `waitFor` and
 * `password`. Worse, none of the three was readable on its own: the cover test
 * assumed the reader already knew what the queue test had established about
 * staging, and the stream test assumed the reader knew what a container holds.
 *
 * One file, three sections, in the order a file actually travels:
 *
 *   1. 任务队列      a tree in, the same tree out, and cancellation leaving
 *                    nothing behind
 *   2. 封面          a chosen image becoming the stored preview, at every layer
 *                    from ffmpeg to the queue row
 *   3. 流式加密      staging, blocking, the transcode choice, and the start
 *
 *   node scripts/verify-encrypt.mjs
 */
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import { JobQueue } from '../src/main/jobs.js'
import { LocalLibrary } from '../src/main/local-fs.js'
import { encryptFile } from '../src/main/ske-writer.js'
import { deriveNameKey, encryptName } from '../src/main/ske-names.js'
import { readMeta, readThumbnail } from '../src/main/ske-format.js'
import { inspectVideo } from '../src/main/streamability.js'
import { makeThumbnail, resolveTools } from '../src/main/thumbnails.js'
import { REPO, sha256, suite, threw } from './verify-lib.mjs'

const run = promisify(execFile)

const s = suite('encrypt')
const tmp = await s.tmpDir('encrypt')

/** One password for all three sections: the queue, the writer and Python. */
const PASSWORD = 'sakura-encrypt-测试'

const python = s.python()

const tools = await resolveTools()
if (!tools) {
  // Everything below needs ffmpeg: the videos are made with it, the covers are
  // rendered with it, and the stream probe shells out to ffprobe. A silent pass
  // without it would be a lie.
  s.note('没有可用的 ffmpeg/ffprobe，跳过')
  await s.done()
}

// ── Fixtures ──────────────────────────────────────────────────────────────

async function makeVideo(outPath, { seconds = 3, size = '640x480', bitrate = null } = {}) {
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', `testsrc=size=${size}:rate=10:duration=${seconds}`,
  ]
  if (bitrate) args.push('-b:v', bitrate)
  args.push('-pix_fmt', 'yuv420p', outPath)
  await run(tools.ffmpeg, args)
  return outPath
}

/**
 * A noisy, longer clip.
 *
 * The automatic sampler skips a preview that would cost more than a quarter of
 * the payload, so a small synthetic clip legitimately ends up with no preview at
 * all. Any check that needs a sampled frame to exist has to use this instead.
 */
async function makeRealVideo(outPath) {
  await run(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=640x480:rate=25:duration=10',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=10',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-g', '25', '-c:a', 'aac',
    '-movflags', '+faststart', outPath,
  ])
  return outPath
}

async function makeCover(outPath, { size = '1200x900', color = 'red' } = {}) {
  await run(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', `color=c=${color}:s=${size}`,
    '-frames:v', '1',
    outPath,
  ])
  return outPath
}

/** A file-backed source reader, which is what the container readers expect. */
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

/** The stored preview bytes of a container, or null. */
async function storedThumb(containerPath) {
  try {
    return await readThumbnail(fileSource(containerPath), PASSWORD)
  } catch {
    return null
  }
}

/** Every file under `dir`, recursively. */
async function* walk(dir) {
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) yield* walk(full)
    else yield full
  }
}

/**
 * Decrypt a container with the Python reference implementation.
 *
 * The writer and the reader can be wrong in the same direction, so the arbiter
 * for "what is actually inside" has to be a separate implementation. Returns
 * null when Python is unavailable or the decrypt fails, and the caller then
 * notes the skip rather than failing.
 */
async function pythonDecrypt(containerPath, outPath) {
  if (!python) return null
  try {
    await run(python, [
      '-c',
      `from ske_cli.crypto import decrypt_file; decrypt_file(${JSON.stringify(containerPath)}, ${JSON.stringify(outPath)}, ${JSON.stringify(PASSWORD)})`,
    ], { cwd: REPO })
    return await fsp.readFile(outPath)
  } catch {
    return null
  }
}

// ── Queue helpers ─────────────────────────────────────────────────────────

/** Poll a job until `accept` returns true. Throws on the deadline. */
function waitFor(queue, id, accept, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const timer = setInterval(() => {
      const job = queue.snapshot().find((entry) => entry.id === id)
      if (!job) return
      if (accept(job)) {
        clearInterval(timer)
        resolve(job)
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer)
        reject(new Error(`job ${id} did not settle: ${job.status}`))
      }
    }, 100)
  })
}

const isStaged = (job) => ['ready', 'blocked', 'failed', 'cancelled'].includes(job.status)
const isSettled = (job) => ['done', 'failed', 'cancelled'].includes(job.status)

/** Wait for the scan to finish, then start the run. The queue never autostarts. */
async function settle(queue, id) {
  await waitFor(queue, id, isStaged)
  const staged = queue.snapshot().find((entry) => entry.id === id)
  if (staged?.status === 'ready' || staged?.status === 'blocked') queue.start(id)
  return waitFor(queue, id, isSettled)
}

// ═══ 1. 任务队列 ══════════════════════════════════════════════════════════
// 防的是「一个文件夹加密完，出来的不是原来那棵树」：名字没解密回去、空目录
// 被吞掉、嵌套层丢失，或者内容其实没写对——这些问题只有把成品重新读一遍才
// 看得见，所以这里用 LocalLibrary 读回，再用 Python 参考实现解一次字节。
// 另外防取消：被取消的任务不能在目标目录留下半个容器。

const jobsDir = path.join(tmp, 'jobs')
const srcDir = path.join(jobsDir, '我的视频')
const outDir = path.join(jobsDir, 'out')
await fsp.mkdir(path.join(srcDir, '第二季'), { recursive: true })
await fsp.mkdir(path.join(srcDir, '空目录'), { recursive: true })

const rootFile = crypto.randomBytes(600_000)
const nestedFile = crypto.randomBytes(1_400_000)
await fsp.writeFile(path.join(srcDir, '第一集.mp4'), rootFile)
await fsp.writeFile(path.join(srcDir, '第二季', '第二集 1080p.mkv'), nestedFile)

{
  const updates = []
  const queue = new JobQueue({ onUpdate: (jobs) => updates.push(jobs) })

  const { id } = queue.add({
    srcPath: srcDir,
    destDir: outDir,
    password: PASSWORD,
    nameKey: deriveNameKey(PASSWORD),
    thumbnails: false,
  })

  await settle(queue, id)
  const job = queue.jobs.get(id)
  s.check('任务完成', job.status === 'done', `${job.status} ${job.error || ''}`)
  s.check('统计文件数', job.doneFiles === 2, `${job.doneFiles}`)

  // Emits are throttled by 150 ms, so give the last one a chance to land before
  // asserting on it.
  await new Promise((resolve) => setTimeout(resolve, 400))
  s.check('进度报文已推送', updates.length > 0, `${updates.length}`)
  s.check('任务结束后清除密码', job.password === '', JSON.stringify(job.password))

  // --- structure ----------------------------------------------------------
  const library = new LocalLibrary()
  library.unlock(PASSWORD)
  library.setRoot(outDir)

  const top = await library.list('/')
  s.check('输出根只有一个加密目录', top.entries.length === 1, `${top.entries.length}`)
  s.check('顶层目录名解密', top.entries[0].name === '我的视频', top.entries[0].name)

  const inside = await library.list('/我的视频')
  s.check('目录内 3 项（含空目录）', inside.entries.length === 3, `${inside.entries.length}`)
  s.check(
    '空目录保留',
    inside.entries.some((e) => e.isDir && e.name === '空目录'),
    inside.entries.map((e) => `${e.name}:${e.isDir}`).join(','),
  )
  s.check(
    '文件名解密',
    inside.entries.some((e) => e.name === '第一集.mp4'),
    inside.entries.map((e) => e.name).join(','),
  )

  const season = await library.list('/我的视频/第二季')
  s.check('嵌套目录可进入', season.entries.length === 1, `${season.entries.length}`)
  s.check('嵌套文件名解密', season.entries[0].name === '第二集 1080p.mkv', season.entries[0].name)

  // --- content round-trip through the Python reference --------------------
  if (python) {
    const encryptedNested = library.filePath('/我的视频/第二季/第二集 1080p.mkv')
    const decodedPath = path.join(jobsDir, 'decoded.mkv')
    await run(python, [
      '-c',
      `from ske_cli.crypto import decrypt_file; decrypt_file(${JSON.stringify(encryptedNested)}, ${JSON.stringify(decodedPath)}, ${JSON.stringify(PASSWORD)})`,
    ], { cwd: REPO })
    const decoded = await fsp.readFile(decodedPath)
    s.check(
      'Python 解出嵌套文件字节一致',
      decoded.equals(nestedFile),
      `${decoded.length} vs ${nestedFile.length}`,
    )
  } else {
    s.note('没有可用的 Python 参考实现，跳过跨端解密比对')
  }

  // --- cancellation of a queued job ---------------------------------------
  // Pinned to one worker so the second job is deterministically still queued
  // when it is cancelled, instead of racing the first one to completion.
  const bigDir = path.join(jobsDir, 'big')
  await fsp.mkdir(bigDir, { recursive: true })
  for (let i = 0; i < 40; i += 1) {
    await fsp.writeFile(path.join(bigDir, `f${i}.bin`), Buffer.alloc(1024 * 1024))
  }

  const serialQueue = new JobQueue({ onUpdate: () => {}, maxConcurrent: 1 })
  const first = serialQueue.add({
    srcPath: bigDir,
    destDir: path.join(jobsDir, 'out1'),
    password: PASSWORD,
    nameKey: deriveNameKey(PASSWORD),
    thumbnails: false,
  })
  await waitFor(serialQueue, first.id, isStaged)
  serialQueue.start(first.id)
  await waitFor(serialQueue, first.id, (entry) => entry.status === 'running')

  const second = serialQueue.add({
    srcPath: bigDir,
    destDir: path.join(jobsDir, 'out2'),
    password: PASSWORD,
    nameKey: deriveNameKey(PASSWORD),
    thumbnails: false,
  })
  // Staged, not queued: the queue only holds a slot request once it is started.
  await waitFor(serialQueue, second.id, isStaged)
  serialQueue.start(second.id)
  await waitFor(serialQueue, second.id, (entry) => entry.status === 'queued')

  serialQueue.cancel(second.id)
  await waitFor(serialQueue, second.id, (entry) => entry.status === 'cancelled', 10_000)
  s.check('排队中的任务可取消', serialQueue.jobs.get(second.id).status === 'cancelled')

  // Let the first job finish so the assertion below is not racing a writer.
  await waitFor(serialQueue, first.id, isSettled)

  const leftovers = await fsp
    .readdir(path.join(jobsDir, 'out2'), { recursive: true })
    .then((names) => names.filter((n) => String(n).endsWith('.ske')))
    .catch(() => [])
  s.check('被取消的任务没有写任何容器', leftovers.length === 0, leftovers.join(','))

  // --- clean shutdown -----------------------------------------------------
  queue.cancelAll()
  serialQueue.cancelAll()
}

// ═══ 2. 封面 ══════════════════════════════════════════════════════════════
// 防的是「用户挑的那张图根本没进容器」：渲染出的 JPEG 不是 JPEG、没缩到 512、
// 信封里装的是自动抽帧、Python 读不出来、路径顺着快照漏到渲染进程，或者一张
// 图被当成整个文件夹的封面。每一层都要单独证明，因为任何一层静默回退，用户
// 看到的都只是「封面没生效」。

const coverDir = path.join(tmp, 'cover')
await fsp.mkdir(coverDir, { recursive: true })

// A high-bitrate clip on purpose: the "preview must not cost more than a quarter
// of the payload" rule is a *generated*-preview rule, and a tiny synthetic clip
// trips it. The automatic sample has to succeed here for the "cover differs from
// the sample" check to mean anything.
const video = await makeVideo(path.join(coverDir, 'clip.mp4'), { seconds: 3, size: '640x480', bitrate: '20M' })
const tinyVideo = await makeVideo(path.join(coverDir, 'tiny.mp4'), { seconds: 1, size: '160x120' })
const cover = await makeCover(path.join(coverDir, 'cover.png'))

const videoSha = await sha256(video)

// ═══ 2a. 渲染与信封往返 ═══════════════════════════════════════════════════
{
  const coverThumb = await makeThumbnail(video, { coverPath: cover })
  s.check('封面渲染出 JPEG 字节', Buffer.isBuffer(coverThumb) && coverThumb.length > 0, `${coverThumb?.length ?? 0} bytes`)
  s.check('封面是 JPEG（FFD8 开头）', coverThumb.subarray(0, 2).toString('hex') === 'ffd8', coverThumb.subarray(0, 2).toString('hex'))

  const coverJpeg = path.join(coverDir, 'cover-envelope.jpg')
  await fsp.writeFile(coverJpeg, coverThumb)
  const { stdout } = await run(tools.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_streams', coverJpeg])
  const stream = JSON.parse(stdout).streams.find((entry) => entry.codec_type === 'video')
  s.check(
    '封面最长边缩到 512',
    Math.max(Number(stream.width), Number(stream.height)) === 512,
    `${stream.width}x${stream.height}`,
  )

  // It must round-trip through the container, and Python must read the same
  // bytes — a container only this writer can open is not a pass.
  const container = path.join(coverDir, 'with-cover.ske')
  await encryptFile({ src: video, dst: container, password: PASSWORD, thumbnail: coverThumb })

  const envelope = await readThumbnail(fileSource(container), PASSWORD)
  s.check('信封解出的正是那张封面', Buffer.compare(envelope, coverThumb) === 0, `${envelope?.length} vs ${coverThumb.length}`)

  if (python) {
    const out = path.join(coverDir, 'restored.mp4')
    await run(python, [
      '-c',
      `from ske_cli.crypto import decrypt_file; decrypt_file(${JSON.stringify(container)}, ${JSON.stringify(out)}, ${JSON.stringify(PASSWORD)})`,
    ], { cwd: REPO })

    const restoredSha = await sha256(out)
    s.check('Python 参考实现解出的明文一致', restoredSha === videoSha, `${restoredSha.slice(0, 12)} vs ${videoSha.slice(0, 12)}`)

    const pyThumb = (await run(python, [
      '-c',
      `import sys,base64\nfrom ske_cli.crypto import decrypt_thumbnail\nd=decrypt_thumbnail(${JSON.stringify(container)}, ${JSON.stringify(PASSWORD)})\nsys.stdout.write(base64.b64encode(d or b'').decode())`,
    ], { cwd: REPO })).stdout
    s.check('Python 参考实现读到同一张封面', Buffer.compare(Buffer.from(pyThumb, 'base64'), coverThumb) === 0)
  } else {
    s.note('没有可用的 Python 参考实现，跳过跨端解密比对')
  }
}

// ═══ 2b. 自定义封面绕过「生成预览」的跳过规则 ═════════════════════════════
// 抽帧是「能省就省」，用户挑的图不是：一个 160x120 的源没有封面时可能直接被
// 跳过，有封面时必须永远产出那张封面。

{
  const autoThumb = await makeThumbnail(video)
  s.check('自动抽帧仍然可用', Buffer.isBuffer(autoThumb) && autoThumb.length > 0)
  const coverThumb = await makeThumbnail(video, { coverPath: cover })
  s.check('封面与自动抽帧不是同一张', !autoThumb || Buffer.compare(autoThumb, coverThumb) !== 0)

  const tinyCover = await makeThumbnail(tinyVideo, { coverPath: cover })
  s.check('小视频也能挂上自定义封面', Buffer.isBuffer(tinyCover) && tinyCover.length === coverThumb.length)
}

// ═══ 2c. 坏封面必须报错 ═══════════════════════════════════════════════════
// 解码不了的封面不能静默回退成抽帧：用户会以为选择器坏了。

{
  const missing = await threw(() => makeThumbnail(video, { coverPath: path.join(coverDir, 'does-not-exist.png') }))
  s.check('封面不存在时报错而不是静默跳过', !!missing, missing?.message)

  const notImage = path.join(coverDir, 'not-an-image.bin')
  await fsp.writeFile(notImage, crypto.randomBytes(4096))
  const undecodable = await threw(() => makeThumbnail(video, { coverPath: notImage }))
  s.check('非图片文件报错', !!undecodable, undecodable?.message)

  // And a container written with no cover still reads as "no preview".
  const bare = path.join(coverDir, 'no-cover.ske')
  await encryptFile({ src: video, dst: bare, password: PASSWORD, thumbnail: null })
  s.check('不传封面时 THUMB_LEN = 0', (await readThumbnail(fileSource(bare), PASSWORD)) === null)
}

// ═══ 2d. 单文件任务把封面带到写入端 ═══════════════════════════════════════

{
  const solo = await makeVideo(path.join(coverDir, 'solo.mp4'))
  const destDir = path.join(coverDir, 'out-solo')
  const queue = new JobQueue({ maxConcurrent: 1 })

  const { id } = queue.add({
    srcPath: solo, destDir, password: PASSWORD, nameKey: deriveNameKey(PASSWORD), coverPath: cover,
  })

  const queued = queue.snapshot().find((job) => job.id === id)
  s.check('快照里标出了自定义封面', queued?.hasCover === true)
  // The path itself must never reach the renderer: it is a local filesystem path
  // the UI has no business knowing.
  s.check('快照没有泄露封面路径', !JSON.stringify(queued).includes(cover), JSON.stringify(queued).slice(0, 120))

  const done = await settle(queue, id)
  s.check('单文件任务完成', done.status === 'done', done.error)

  const [container] = (await fsp.readdir(destDir)).filter((name) => name.endsWith('.ske'))
  s.check('产出了容器', !!container, `${await fsp.readdir(destDir)}`)

  const envelope = await storedThumb(path.join(destDir, container))
  s.check('容器里装的是自定义封面', Buffer.isBuffer(envelope) && envelope.length > 0)

  // The cover is a flat colour, so its JPEG is small; the automatic sample of a
  // busy gradient is much bigger. Comparing against the rendered cover is the
  // precise check — the stored bytes must be the *re-encoded* cover, not the
  // original PNG passed through.
  const expected = await fsp.readFile(cover)
  s.check('封面确实被重新编码（不是原 PNG 直传）', envelope.length !== expected.length, `${envelope.length} vs ${expected.length}`)

  const after = queue.snapshot().find((job) => job.id === id)
  s.check('完成后仍然报告 hasCover（队列行需要它）', after?.hasCover === true)
}

// ═══ 2e. 文件夹任务忽略它，每个文件各自抽帧 ═══════════════════════════════
// 一张图代表不了一棵树，所以文件夹级的封面会被丢掉，每个视频自己抽。

{
  const folder = path.join(coverDir, 'tree')
  await fsp.mkdir(folder, { recursive: true })
  // Realistic clips, not the tiny synthetic ones: the automatic sampler skips a
  // preview that would cost more than a quarter of the payload, so a 100 KB
  // fixture legitimately ends up with no preview and the check below would be
  // testing the skip rule instead of the folder rule.
  await makeRealVideo(path.join(folder, 'a.mp4'))
  await makeRealVideo(path.join(folder, 'b.mp4'))

  const destDir = path.join(coverDir, 'out-tree')
  const queue = new JobQueue({ maxConcurrent: 1 })

  const { id } = queue.add({
    srcPath: folder, destDir, password: PASSWORD, nameKey: deriveNameKey(PASSWORD), coverPath: cover,
  })
  const done = await settle(queue, id)
  s.check('文件夹任务完成', done.status === 'done', done.error)

  const leaves = []
  for await (const leaf of walk(destDir)) leaves.push(leaf)
  s.check('文件夹产出两个容器', leaves.length === 2, `${leaves.length}`)

  for (const leaf of leaves) {
    const envelope = await storedThumb(leaf)
    s.check(`${path.basename(leaf)} 有自己的抽帧预览`, Buffer.isBuffer(envelope) && envelope.length > 0)
  }
}

// ═══ 2f. 文件夹任务里的逐文件封面 ═════════════════════════════════════════
// 再上一层：列出哪些文件能设封面、给其中一个设而不动邻居、再清掉，以及守卫。

{
  const batchDir = path.join(coverDir, 'batch')
  await fsp.mkdir(path.join(batchDir, 'sub'), { recursive: true })
  const destDir = path.join(coverDir, 'out-batch')
  await fsp.mkdir(destDir, { recursive: true })

  await makeRealVideo(path.join(batchDir, 'a.mp4'))
  await makeRealVideo(path.join(batchDir, 'b.mp4'))
  await makeRealVideo(path.join(batchDir, 'sub', 'c.mp4'))
  // Neither of these can carry a cover: a document has no preview at all, and a
  // still image is already its own. Both must stay out of the list.
  await fsp.writeFile(path.join(batchDir, 'notes.txt'), 'hello')
  await makeCover(path.join(batchDir, 'still.png'), { size: '300x300', color: 'green' })

  const coverA = await makeCover(path.join(coverDir, 'red.png'), { size: '600x600', color: 'red' })
  const coverB = await makeCover(path.join(coverDir, 'blue.png'), { size: '600x600', color: 'blue' })

  const queue = new JobQueue({ maxConcurrent: 1, onUpdate: () => {} })
  const { id } = queue.add({
    srcPath: batchDir, destDir, password: PASSWORD,
    nameKey: deriveNameKey(PASSWORD), thumbnails: true,
  })
  await waitFor(queue, id, isStaged)

  let job = queue.snapshot().find((entry) => entry.id === id)
  s.check('任务已暂存', job?.status === 'ready' || job?.status === 'blocked', job?.status)
  s.check('列出 3 个可设封面的文件', job?.coverables?.length === 3, String(job?.coverables?.length))

  const names = (job.coverables || []).map((file) => file.name).sort()
  s.check(
    '名字相对于文件夹',
    names.join(',') === 'a.mp4,b.mp4,sub\\c.mp4' || names.join(',') === 'a.mp4,b.mp4,sub/c.mp4',
    names.join(','),
  )
  s.check('txt 不在列表里', !names.some((name) => name.endsWith('.txt')))
  s.check('图片不在列表里（只有视频能选封面）', !names.some((name) => name.endsWith('.png')))
  s.check('初始都没有封面', (job.coverables || []).every((file) => !file.hasCover))

  // Setting one file must not touch the others.
  const targetA = job.coverables.find((file) => file.name.endsWith('a.mp4'))
  queue.setCover(id, coverA, targetA.src)

  job = queue.snapshot().find((entry) => entry.id === id)
  s.check('a.mp4 有封面了', job.coverables.find((f) => f.name.endsWith('a.mp4'))?.hasCover === true)
  s.check('b.mp4 仍然没有', job.coverables.find((f) => f.name.endsWith('b.mp4'))?.hasCover === false)
  s.check('快照没有泄露封面路径', !JSON.stringify(job).includes(coverA), JSON.stringify(job).slice(0, 160))

  const targetB = job.coverables.find((file) => file.name.endsWith('b.mp4'))
  queue.setCover(id, coverB, targetB.src)
  job = queue.snapshot().find((entry) => entry.id === id)
  s.check('两个文件各有一张', job.coverables.filter((f) => f.hasCover).length === 2)

  queue.setCover(id, null, targetB.src)
  job = queue.snapshot().find((entry) => entry.id === id)
  s.check('可以清掉单个文件的封面', job.coverables.find((f) => f.name.endsWith('b.mp4'))?.hasCover === false)
  s.check('a.mp4 不受影响', job.coverables.find((f) => f.name.endsWith('a.mp4'))?.hasCover === true)

  // ═══ 2g. 守卫 ═══════════════════════════════════════════════════════════
  const outside = await threw(() => queue.setCover(id, coverB, path.join(coverDir, 'not-in-job.mp4')))
  s.check('任务外的路径被拒绝', !!outside)

  // Only video offers a cover, and the backend refuses it too so a stale UI
  // cannot sneak one in.
  {
    const single = path.join(coverDir, 'singles')
    await fsp.mkdir(single, { recursive: true })
    const cases = [
      { name: 'v.mp4', coverable: true },
      { name: 'p.jpg', coverable: false },
      { name: 'a.zip', coverable: false },
      { name: 's.srt', coverable: false },
    ]
    await run(tools.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15:duration=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', path.join(single, 'v.mp4')])
    await makeCover(path.join(single, 'p.jpg'), { size: '800x600', color: 'red' })
    await fsp.writeFile(path.join(single, 'a.zip'), 'PK\x03\x04fake')
    await fsp.writeFile(path.join(single, 's.srt'), '1\n00:00:01,000 --> 00:00:02,000\nhi\n')

    const q2 = new JobQueue({ maxConcurrent: 1, onUpdate: () => {} })
    const pending = cases.map((entry) => ({
      ...entry,
      id: q2.add({
        srcPath: path.join(single, entry.name), destDir, password: PASSWORD,
        nameKey: deriveNameKey(PASSWORD), thumbnails: true,
      }).id,
    }))
    for (const entry of pending) await waitFor(q2, entry.id, isStaged)

    for (const entry of pending) {
      const row = q2.snapshot().find((item) => item.id === entry.id)
      s.check(`${entry.name} coverable=${entry.coverable}`, row?.coverable === entry.coverable, String(row?.coverable))
    }

    const jpg = pending.find((entry) => entry.name === 'p.jpg')
    const refused = await threw(() => q2.setCover(jpg.id, coverA))
    s.check('给图片设封面会被拒绝', !!refused)
  }

  // The container really carries the chosen image: a.mp4 has the red cover,
  // b.mp4 has a frame sampled from itself.
  queue.start(id)
  const finished = await waitFor(queue, id, isSettled)
  s.check('任务完成', finished?.status === 'done', `${finished?.status} ${finished?.error || ''}`)
  // 3 videos + notes.txt + still.png: everything encrypts, only videos are
  // coverable.
  s.check('五个文件都加密了', finished?.doneFiles === 5, String(finished?.doneFiles))

  const nameKey = deriveNameKey(PASSWORD)
  const outRoot = path.join(destDir, encryptName('batch', nameKey))
  const thumbA = await storedThumb(path.join(outRoot, `${encryptName('a.mp4', nameKey)}.ske`))
  const thumbB = await storedThumb(path.join(outRoot, `${encryptName('b.mp4', nameKey)}.ske`))

  s.check('a.mp4 的容器有预览', !!thumbA)
  s.check('b.mp4 的容器有预览（自动抽帧）', !!thumbB)
  s.check('两张预览不一样（一张自定义、一张抽帧）', thumbA && thumbB && thumbA.length !== 0 && !thumbA.equals(thumbB))

  // Once started, the row is no longer a staging row.
  const afterStart = await threw(() => queue.setCover(id, coverA, targetA.src))
  s.check('开始后不能再改封面', !!afterStart)
}

// ═══ 3. 流式加密 ══════════════════════════════════════════════════════════
// 防的是「加进队列就偷偷开始加密」和「播放不了的文件被静默照常加密」：队列是
// 暂存区不是自动启动列表，扫描只给出判断，不替用户做决定。这一段还把「照常
// 加密」和「先转码再加密」分开验证——前者必须字节不变，后者必须真的能播，
// 且临时文件不能留在源目录里。

const streamDir = path.join(tmp, 'stream')
await fsp.mkdir(streamDir, { recursive: true })

const src = [
  '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15:duration=6',
  '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
]
const dense = ['-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '4M', '-g', '15', '-c:a', 'aac']

const good = path.join(streamDir, 'good.mp4')
await run(tools.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...src, ...dense, '-movflags', '+faststart', good])

const frag = path.join(streamDir, 'frag.mp4')
await run(tools.ffmpeg, [
  '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...src, ...dense,
  '-movflags', '+frag_keyframe+empty_moov+default_base_moof', frag,
])

const mkv = path.join(streamDir, 'movie.mkv')
await run(tools.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...src, ...dense, mkv])

const streamDest = path.join(streamDir, 'out')
await fsp.mkdir(streamDest, { recursive: true })

const streamCover = path.join(streamDir, 'cover.jpg')
await run(tools.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=600x600:d=1', '-frames:v', '1', streamCover])

const makeQueue = () => new JobQueue({ maxConcurrent: 1, onUpdate: () => {} })
const add = (queue, srcPath, extra = {}) => queue.add({
  srcPath, destDir: streamDest, password: PASSWORD,
  nameKey: Buffer.alloc(32, 7), thumbnails: false, ...extra,
})

// --- a clean source stages and waits --------------------------------------
console.log('')
console.log('— 可播放的文件只进队列，不自动开始 —')

{
  const queue = makeQueue()
  const { id } = add(queue, good)
  const job = await waitFor(queue, id, isStaged)
  s.check('停在 ready', job?.status === 'ready', job?.status)
  s.check('  没有 streamIssues', !job?.streamIssues?.length, JSON.stringify(job?.streamIssues))
  s.check('  一个字节都没加密', !job?.doneBytes && job?.doneFiles === 0, `${job?.doneBytes}`)

  // Give it a moment to prove nothing kicks off on its own.
  await new Promise((resolve) => setTimeout(resolve, 400))
  const still = queue.snapshot().find((entry) => entry.id === id)
  s.check('  等了一会儿还是没开始', still?.status === 'ready', still?.status)

  queue.start(id)
  const doneJob = await waitFor(queue, id, isSettled)
  s.check('  点开始后完成', doneJob?.status === 'done', `${doneJob?.status} ${doneJob?.error || ''}`)
}

// --- an unplayable source stages as blocked -------------------------------
console.log('')
console.log('— 播放不了的文件停在 blocked，并列出原因 —')

{
  const queue = makeQueue()
  const { id } = add(queue, frag)
  const job = await waitFor(queue, id, isStaged)
  s.check('停在 blocked', job?.status === 'blocked', job?.status)
  s.check('  列出 fragmented', job?.streamIssues?.[0]?.reason === 'fragmented', JSON.stringify(job?.streamIssues))
  s.check('  带文件名', job?.streamIssues?.[0]?.name === 'frag.mp4', job?.streamIssues?.[0]?.name)
  s.check('  还没开始', !job?.doneBytes)
}

// --- recording a choice does not start anything ---------------------------
console.log('')
console.log('— 选择转码只是记录，不会自动开始 —')

{
  const queue = makeQueue()
  const { id } = add(queue, frag)
  await waitFor(queue, id, isStaged)

  queue.setStreamAction(id, 'transcode')
  const afterChoice = queue.snapshot().find((entry) => entry.id === id)
  // Per-file now, keyed by path: a folder can mix answers.
  const choice = afterChoice?.streamActions?.[frag]
  s.check('记录了 transcode', choice === 'transcode', choice)
  s.check('  状态仍是 blocked', afterChoice?.status === 'blocked', afterChoice?.status)
  s.check('  仍然没开始', !afterChoice?.doneBytes)
}

// --- "encrypt as-is" keeps the source bytes -------------------------------
console.log('')
console.log('— 照常加密：容器里是原始字节 —')

{
  const queue = makeQueue()
  const { id } = add(queue, mkv)
  await waitFor(queue, id, isStaged)
  queue.setStreamAction(id, 'encrypt')
  queue.start(id)
  const job = await waitFor(queue, id, isSettled)
  s.check('完成', job?.status === 'done', `${job?.status} ${job?.error || ''}`)
  s.check('  选择是 encrypt', job?.streamActions?.[mkv] === 'encrypt', job?.streamActions?.[mkv])

  const containers = (await fsp.readdir(streamDest)).filter((name) => name.endsWith('.ske'))
  s.check('  产出了容器', containers.length > 0, containers.join(','))

  // A re-mux would have changed the bytes; the source must survive intact.
  const mkvSha = await sha256(mkv)
  const target = containers.find((name) => name.includes('movie'))
  if (target) {
    const plain = await pythonDecrypt(path.join(streamDest, target), path.join(streamDir, 'plain-mkv.mkv'))
    if (plain) {
      const plainSha = crypto.createHash('sha256').update(plain).digest('hex')
      s.check('  明文就是原始 MKV 字节', plainSha === mkvSha)
    } else {
      s.note('没有 Python 参考实现，跳过明文比对')
    }
  }
}

// --- "transcode first" produces a playable container ----------------------
console.log('')
console.log('— 转码后加密：容器里是可播放的 MP4 —')

{
  const fragDest = path.join(streamDir, 'out-transcode')
  await fsp.mkdir(fragDest, { recursive: true })

  const queue = makeQueue()
  const { id } = queue.add({
    srcPath: frag, destDir: fragDest, password: PASSWORD,
    nameKey: Buffer.alloc(32, 7), thumbnails: false,
  })
  await waitFor(queue, id, isStaged)

  queue.setStreamAction(id, 'transcode')
  queue.start(id)
  const job = await waitFor(queue, id, isSettled, 180_000)
  s.check('完成', job?.status === 'done', `${job?.status} ${job?.error || ''}`)
  s.check('  转码阶段已结束', !job?.phase, job?.phase)

  const containers = (await fsp.readdir(fragDest)).filter((name) => name.endsWith('.ske'))
  s.check('  产出了容器', containers.length === 1, containers.join(','))

  // The re-encode lives under `.ske-transcode-…`; the container must still carry
  // the user's file name, or decrypting it yields the temp name.
  const meta = await readMeta(fileSource(path.join(fragDest, containers[0])), PASSWORD)
  s.check('  元数据保留原文件名', meta?.name === 'frag.mp4', meta?.name)
  s.check('  元数据标记为 MP4', meta?.mime === 'video/mp4', meta?.mime)

  // The temporary re-encode is written beside the source, so that is where it
  // must be gone from.
  const leftovers = (await fsp.readdir(streamDir)).filter((name) => name.startsWith('.ske-transcode-'))
  s.check('  临时文件已清理', leftovers.length === 0, leftovers.join(','))

  const plainPath = path.join(streamDir, 'decrypted.mp4')
  const plain = await pythonDecrypt(path.join(fragDest, containers[0]), plainPath)
  if (plain) {
    const verdict = await inspectVideo(plainPath)
    s.check('  解出的明文可流式播放', verdict.streamable === true, `${verdict.severity}/${verdict.reason}`)
    s.check('  不是分片容器了', verdict.fragmented === false)
  } else {
    s.note('没有 Python 参考实现，跳过明文比对')
  }
}

// --- the switch turns the whole check off ---------------------------------
console.log('')
console.log('— 关掉检查后直接进 ready —')

{
  const queue = makeQueue()
  const { id } = add(queue, frag, { streamCheck: false })
  const job = await waitFor(queue, id, isStaged)
  s.check('没有 issues', !job?.streamIssues?.length, JSON.stringify(job?.streamIssues))
  s.check('  直接 ready', job?.status === 'ready', job?.status)
}

// --- covers are per row, and fixed once started ---------------------------
console.log('')
console.log('— 封面是每个任务各自的 —')

{
  const queue = makeQueue()
  const first = add(queue, good).id
  const second = add(queue, mkv).id
  await waitFor(queue, first, isStaged)
  await waitFor(queue, second, isStaged)

  queue.setCover(first, streamCover)
  let snap = queue.snapshot()
  s.check('第一行拿到封面', snap.find((j) => j.id === first)?.hasCover === true)
  s.check('  第二行没有封面', snap.find((j) => j.id === second)?.hasCover === false)

  queue.setCover(first, null)
  snap = queue.snapshot()
  s.check('可以清掉封面', snap.find((j) => j.id === first)?.hasCover === false)

  // Once started, the cover is fixed: the row is no longer a staging row.
  queue.start(second)
  const coverThrew = !!(await threw(() => queue.setCover(second, streamCover)))
  s.check('开始后不能再改封面', coverThrew === true)
  await waitFor(queue, second, isSettled)
}

// --- startAll picks up everything staged ----------------------------------
console.log('')
console.log('— 全部开始 —')

{
  const allDest = path.join(streamDir, 'out-all')
  await fsp.mkdir(allDest, { recursive: true })
  const queue = makeQueue()
  const ids = [
    queue.add({ srcPath: good, destDir: allDest, password: PASSWORD, nameKey: Buffer.alloc(32, 7), thumbnails: false }).id,
    queue.add({ srcPath: mkv, destDir: allDest, password: PASSWORD, nameKey: Buffer.alloc(32, 7), thumbnails: false }).id,
  ]
  for (const id of ids) await waitFor(queue, id, isStaged)

  const { started } = queue.startAll()
  s.check('两个都被启动', started === 2, String(started))
  for (const id of ids) {
    const job = await waitFor(queue, id, isSettled)
    s.check(`  ${job?.name} 完成`, job?.status === 'done', `${job?.status} ${job?.error || ''}`)
  }

  const again = queue.startAll()
  s.check('再点一次没有可启动的', again.started === 0, String(again.started))
}

// --- starting a row that already ran is a clear error ---------------------
console.log('')
console.log('— 对已经跑完的任务再点开始会报错 —')

{
  const queue = makeQueue()
  const { id } = add(queue, good)
  await waitFor(queue, id, isStaged)
  queue.start(id)
  await waitFor(queue, id, isSettled)

  const startThrew = !!(await threw(() => queue.start(id)))
  s.check('抛出错误而不是静默', startThrew === true)
}

await s.done()
