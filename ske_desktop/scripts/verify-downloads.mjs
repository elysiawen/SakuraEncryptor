/**
 * Download queue and workbench-decrypt checks.
 *
 *   node scripts/verify-downloads.mjs
 *
 * The workbench's decrypt flow is the one place that guesses: it is handed a
 * file or a folder it was never told the shape of, has to recognise containers
 * by their bytes (a library stores them under the encrypted token, without
 * `.ske`), and rebuilds the tree under the decrypted names. A mistake in any of
 * those steps silently writes files into the wrong folder, which is not
 * something a screenshot can catch.
 *
 * Four things are covered:
 *
 *   1. header probing — container or not, preview or not
 *   2. the folder walk — which files count, which are skipped, what the segment
 *      chain looks like
 *   3. writing the preview next to a decrypted file
 *   4. the two entry points that reach them: `addTree`/`scanCovers` on the
 *      download queue, and the encrypt queue's "fill the form, then start"
 *      re-scan
 */
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { DownloadQueue } from '../src/main/downloads.js'
import { MediaRegistry } from '../src/main/media-router.js'
import { JobQueue } from '../src/main/jobs.js'
import { encryptName, deriveNameKey } from '../src/main/ske-names.js'
import { encryptFile } from '../src/main/ske-writer.js'
import { hasPreview, probeContainer, writeCover } from '../src/main/cover-export.js'
import { addTree, scanCovers, walkContainers } from '../src/main/decrypt-workbench.js'
import { suite, threw } from './verify-lib.mjs'

const s = suite('downloads')
const tmp = await s.tmpDir('downloads')

const PASSWORD = 'sakura-decrypt-测试'
const key = deriveNameKey(PASSWORD)

/** A tiny stand-in for a JPEG: the writer stores whatever bytes it is given. */
const THUMB = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9,
])

async function exists(filePath) {
  try {
    await fsp.access(filePath)
    return true
  } catch {
    return false
  }
}

/** A real container at `dst`, built from random bytes. */
async function makeContainer(dst, { bytes = 4096, thumbnail = THUMB } = {}) {
  const src = `${dst}.plain`
  await fsp.writeFile(src, crypto.randomBytes(bytes))
  await encryptFile({ src, dst, password: PASSWORD, thumbnail })
  await fsp.rm(src, { force: true })
  return dst
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Poll until every download row is settled. */
async function settledDownloads(queue, timeoutMs = 60_000) {
  const startedAt = Date.now()
  for (;;) {
    const rows = queue.snapshot()
    if (rows.length && rows.every((row) => ['done', 'failed', 'cancelled'].includes(row.status))) {
      return rows
    }
    if (Date.now() - startedAt > timeoutMs) throw new Error('downloads did not settle in time')
    await wait(50)
  }
}

/** Poll until one encrypt job is settled. */
async function settledJob(queue, id, timeoutMs = 120_000) {
  const startedAt = Date.now()
  for (;;) {
    const job = queue.snapshot().find((row) => row.id === id)
    if (job && ['done', 'failed', 'cancelled'].includes(job.status)) return job
    if (Date.now() - startedAt > timeoutMs) throw new Error('encrypt job did not settle in time')
    await wait(50)
  }
}

/** Poll until one encrypt job reaches one of `statuses`. */
async function waitForStatus(queue, id, statuses, timeoutMs = 60_000) {
  const startedAt = Date.now()
  for (;;) {
    const job = queue.snapshot().find((row) => row.id === id)
    if (job && statuses.includes(job.status)) return job
    if (Date.now() - startedAt > timeoutMs) throw new Error(`job stuck: ${job?.status}`)
    await wait(50)
  }
}

// ── 1. header probing ─────────────────────────────────────────────────────
console.log('— 只凭文件头判断容器 —')

const probeDir = path.join(tmp, 'probe')
await fsp.mkdir(probeDir, { recursive: true })

// No `.ske` anywhere: that is how a library stores a container, and the reason
// the extension cannot be the test.
const withCover = await makeContainer(path.join(probeDir, encryptName('with-cover.mkv', key)))
const bareContainer = await makeContainer(path.join(probeDir, encryptName('bare.mkv', key)), {
  thumbnail: null,
})
const plainFile = path.join(probeDir, 'notes.txt')
await fsp.writeFile(plainFile, 'hello')

const coverPrefix = await probeContainer(withCover)
s.check('没有 .ske 后缀也能认出容器', !!coverPrefix)
s.check('预览长度可读', coverPrefix?.thumbLen > 0, String(coverPrefix?.thumbLen))
s.check('无预览的容器 thumbLen 为 0', (await probeContainer(bareContainer))?.thumbLen === 0)
s.check('普通文件不是容器', (await probeContainer(plainFile)) === null)
s.check('不存在的路径不是容器', (await probeContainer(path.join(probeDir, 'missing'))) === null)
s.check('hasPreview 只认带预览的容器', (await hasPreview(withCover)) === true)
s.check('hasPreview 对无预览的容器为 false', (await hasPreview(bareContainer)) === false)

// ── 2. the folder walk ────────────────────────────────────────────────────
console.log('')
console.log('— 遍历：哪些文件算数，目录名解不解密 —')

const treeDir = path.join(tmp, 'tree')
const collectionToken = encryptName('合集', key)
const seasonToken = encryptName('第一季', key)
const episodeToken = encryptName('ep01.mkv', key)
const rootEpisodeToken = encryptName('ep00.mkv', key)

await fsp.mkdir(path.join(treeDir, collectionToken, seasonToken), { recursive: true })
const nested = await makeContainer(path.join(treeDir, collectionToken, seasonToken, episodeToken), {
  thumbnail: null,
})
const atRoot = await makeContainer(path.join(treeDir, collectionToken, rootEpisodeToken))
await fsp.writeFile(path.join(treeDir, 'readme.txt'), 'already plaintext')

const found = []
const skipped = await walkContainers(treeDir, {
  nameKey: key,
  onFile: (filePath, segments) => found.push({ filePath, segments }),
})

s.check('两个容器都被找到', found.length === 2, `found=${found.length}`)
s.check('非容器计为跳过', skipped === 1, `skipped=${skipped}`)
s.check(
  '目录名按密码解密后成为层级',
  found.some((item) => item.segments.join('/') === '合集/第一季'),
  JSON.stringify(found.map((item) => item.segments)),
)
s.check(
  '合集中的文件只带一层层级',
  found.some((item) => item.segments.join('/') === '合集'),
  JSON.stringify(found.map((item) => item.segments)),
)

const singleWalk = []
await walkContainers(atRoot, { onFile: (filePath) => singleWalk.push(filePath) })
s.check('单独传一个容器也能走通', singleWalk.length === 1 && singleWalk[0] === atRoot)

const missingWalk = await walkContainers(path.join(tmp, 'nowhere'), { onFile: () => {} })
s.check('不存在的路径不会抛错', missingWalk === 1)

// ── 3. the preview scan ───────────────────────────────────────────────────
console.log('')
console.log('— 预览扫描 —')

const scanned = await scanCovers({ paths: [treeDir], password: PASSWORD })
s.check('扫描列出两个容器', scanned.length === 2, `entries=${scanned.length}`)
s.check('有密码时名字被解密', scanned.some((entry) => entry.name === 'ep01.mkv'))
s.check('只有带预览的容器标记 hasCover', scanned.filter((entry) => entry.hasCover).length === 1)

const anonymous = await scanCovers({ paths: [treeDir] })
s.check('没有密码时保留加密名', anonymous.every((entry) => !entry.name.includes('ep0')))
s.check('没有密码时预览信息仍然可读', anonymous.filter((entry) => entry.hasCover).length === 1)

// ── 4. writing the preview out ────────────────────────────────────────────
console.log('')
console.log('— 封面写出 —')

const coverOut = path.join(tmp, 'cover-out')
await fsp.mkdir(coverOut, { recursive: true })
const outPath = path.join(coverOut, 'movie.mp4')
await fsp.writeFile(outPath, 'plaintext')

await writeCover({ containerPath: withCover, outPath, password: PASSWORD })
const jpgPath = path.join(coverOut, 'movie.jpg')
s.check('封面写成同名 .jpg', await exists(jpgPath))
s.check('封面字节与容器内一致', (await fsp.readFile(jpgPath)).equals(THUMB))

await writeCover({ containerPath: withCover, outPath, password: PASSWORD })
s.check('已有的封面不会被覆盖', await exists(path.join(coverOut, 'movie (2).jpg')))

await writeCover({ containerPath: withCover, outPath, password: '' })
s.check('没有密码时不写封面', !(await exists(path.join(coverOut, 'movie (3).jpg'))))

const wrongPassword = await threw(() => writeCover({ containerPath: withCover, outPath, password: 'nope' }))
s.check('密码错误会抛出，由调用方决定是否忽略', !!wrongPassword)

// ── 5. the workbench entry points ─────────────────────────────────────────
console.log('')
console.log('— addTree：还原真实文件名与目录 —')

const queue = new DownloadQueue({ registry: new MediaRegistry(), onUpdate: () => {} })
const destDir = path.join(tmp, 'decrypted')
await fsp.mkdir(destDir, { recursive: true })

const treeResult = await addTree(queue, {
  path: treeDir,
  destDir,
  password: PASSWORD,
  coverPaths: [atRoot],
})
s.check('返回两个任务 id', treeResult.ids.length === 2, `ids=${treeResult.ids.length}`)
s.check('跳过非容器一个', treeResult.skipped === 1, `skipped=${treeResult.skipped}`)

const rows = await settledDownloads(queue)
s.check('两个任务都完成', rows.every((row) => row.status === 'done'), rows.map((row) => row.status).join(','))
// The walked folder's own name is the root of the rebuilt tree; here it is
// `tree`, which is not a token, so it is kept as-is.
const rebuilt = path.join(destDir, 'tree')
s.check('目录名还原为明文', await exists(path.join(rebuilt, '合集', '第一季', 'ep01.mkv')))
s.check('根层文件落在解密的目录下', await exists(path.join(rebuilt, '合集', 'ep00.mkv')))
s.check('没有留下加密名的文件', !(await exists(path.join(destDir, collectionToken))))
s.check('勾选的容器写出了封面', await exists(path.join(rebuilt, '合集', 'ep00.jpg')))
s.check('没有勾选的容器不写封面', !(await exists(path.join(rebuilt, '合集', '第一季', 'ep01.jpg'))))

const singleContainer = path.join(tmp, encryptName('single.mkv', key))
await fsp.copyFile(withCover, singleContainer)
const singleResult = await addTree(queue, { path: singleContainer, destDir, password: PASSWORD })
s.check('单个容器也返回一个 id', singleResult.ids.length === 1)
await settledDownloads(queue)
s.check('单个容器的名字同样被还原', await exists(path.join(destDir, 'single.mkv')))

const refused = await threw(() => addTree(queue, { path: plainFile, destDir, password: PASSWORD }))
s.check('不是容器时拒绝入队', !!refused)

// ── 6. staging before the form is filled ──────────────────────────────────
console.log('')
console.log('— jobs.start：表单后补后重扫 —')

const jobSrc = path.join(tmp, 'job-src')
await fsp.mkdir(jobSrc, { recursive: true })
const jobSource = path.join(jobSrc, 'doc.bin')
await fsp.writeFile(jobSource, crypto.randomBytes(5000))
const jobOut = path.join(tmp, 'job-out')

const jobQueue = new JobQueue({ maxConcurrent: 1, onUpdate: () => {} })
const added = jobQueue.add({ srcPath: jobSource, destDir: '', password: '', streamCheck: false })
const staged = await waitForStatus(jobQueue, added.id, ['ready', 'failed'])

s.check('目录密码为空也能入队', staged.status === 'ready', String(staged.error || staged.status))
s.check('入队后不会自己开始', staged?.status !== 'queued' && staged?.status !== 'running')

const missingForm = await threw(() => jobQueue.start(added.id, {}))
s.check('缺目录时拒绝开始', !!missingForm)
s.check('被拒绝后仍停在待加密', jobQueue.snapshot().find((job) => job.id === added.id)?.status === 'ready')

await jobQueue.start(added.id, { destDir: jobOut, password: PASSWORD })
const job = await settledJob(jobQueue, added.id)
s.check('补上表单后跑完', job.status === 'done', `${job.status} ${job.error || ''}`)

const expectedName = `${encryptName('doc.bin', deriveNameKey(PASSWORD))}.ske`
s.check('输出按后补的目录与密码重算', await exists(path.join(jobOut, expectedName)))

await s.done()
