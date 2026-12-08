/**
 * Checks the custom-cover path end to end, without Electron.
 *
 *   node scripts/verify-cover.mjs
 *
 * What it proves:
 *   1. A user-supplied image lands in the container's thumbnail envelope as a
 *      512 px JPEG, and the container still decrypts to the original bytes.
 *   2. `readThumbnail` returns exactly those bytes — the envelope AAD, the
 *      THUMB_LEN-includes-tag rule and the body offset all still line up.
 *   3. The automatic sample and the cover produce different previews for the
 *      same source, so the option really is being honoured.
 *   4. The skip rules that exist for *generated* previews do not reject a cover
 *      (a tiny video that would otherwise carry no preview still gets one).
 *   5. A missing or undecodable cover fails loudly instead of writing a
 *      preview-less container.
 *
 * Decryption is delegated to the Python reference (`ske_cli.crypto`), the same
 * way `verify-writer.mjs` does it, so a container that only this writer can read
 * cannot pass.
 */
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { encryptFile } from '../src/main/ske-writer.js'
import { readThumbnail } from '../src/main/ske-format.js'
import { makeThumbnail, resolveTools } from '../src/main/thumbnails.js'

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

/** The Python interpreter that has the project installed, if any. */
function pythonBin() {
  const candidates = [
    path.join(rootDir, '.venv', 'Scripts', 'python.exe'),
    path.join(rootDir, '.venv', 'bin', 'python'),
    'python3',
    'python',
  ]
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['-c', 'import ske_cli.crypto'], {
        cwd: rootDir, stdio: 'ignore',
      })
      return candidate
    } catch {
      // try the next one
    }
  }
  return null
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

async function makeVideo(ffmpeg, outPath, { seconds = 2, size = '320x240', bitrate = null } = {}) {
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', `testsrc=size=${size}:rate=10:duration=${seconds}`,
  ]
  if (bitrate) args.push('-b:v', bitrate)
  args.push('-pix_fmt', 'yuv420p', outPath)
  await run(ffmpeg, args)
  return outPath
}

async function makeCover(ffmpeg, outPath, { size = '1200x900', color = 'red' } = {}) {
  await run(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', `color=c=${color}:s=${size}`,
    '-frames:v', '1',
    outPath,
  ])
  return outPath
}

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ske-cover-'))
const password = 'sakura-cover-test'
const py = pythonBin()

try {
  const tools = await resolveTools()
  if (!tools) {
    console.error('SKIP: no ffmpeg/ffprobe available')
    process.exit(0)
  }

  // --- fixtures -----------------------------------------------------------
  // A high-bitrate clip on purpose: the "preview must not cost more than a
  // quarter of the payload" rule is a *generated*-preview rule, and a tiny
  // synthetic clip trips it. The automatic sample has to succeed here for the
  // "cover differs from the sample" check to mean anything.
  const video = await makeVideo(tools.ffmpeg, path.join(tmp, 'clip.mp4'), {
    seconds: 3, size: '640x480', bitrate: '20M',
  })
  const tinyVideo = await makeVideo(tools.ffmpeg, path.join(tmp, 'tiny.mp4'), {
    seconds: 1,
    size: '160x120',
  })
  const cover = await makeCover(tools.ffmpeg, path.join(tmp, 'cover.png'))

  const videoSha = crypto.createHash('sha256')
    .update(await fsp.readFile(video)).digest('hex')

  // --- 1. the cover becomes the envelope payload --------------------------
  const coverThumb = await makeThumbnail(video, { coverPath: cover })
  check('封面渲染出 JPEG 字节', Buffer.isBuffer(coverThumb) && coverThumb.length > 0,
    `got ${coverThumb?.length ?? 0} bytes`)
  check('封面是 JPEG（FFD8 开头）',
    coverThumb.subarray(0, 2).toString('hex') === 'ffd8',
    coverThumb.subarray(0, 2).toString('hex'))

  const coverJpeg = path.join(tmp, 'cover-envelope.jpg')
  await fsp.writeFile(coverJpeg, coverThumb)
  const { stdout: coverInfoJson } = await run(tools.ffprobe, [
    '-v', 'error', '-print_format', 'json', '-show_streams', coverJpeg,
  ])
  const coverStream = JSON.parse(coverInfoJson).streams.find((s) => s.codec_type === 'video')
  check('封面最长边缩到 512',
    Math.max(Number(coverStream.width), Number(coverStream.height)) === 512,
    `${coverStream.width}x${coverStream.height}`)

  // --- 2. it round-trips through the container ---------------------------
  const container = path.join(tmp, 'with-cover.ske')
  await encryptFile({ src: video, dst: container, password, thumbnail: coverThumb })

  const envelope = await readThumbnail(fileSource(container), password)
  check('信封解出的正是那张封面', Buffer.compare(envelope, coverThumb) === 0,
    `${envelope?.length} vs ${coverThumb.length}`)

  if (py) {
    // The Python reference must agree on both the preview and the plaintext:
    // a container only this writer can read would otherwise pass.
    const out = path.join(tmp, 'restored.mp4')
    execFileSync(py, [
      '-c',
      `from ske_cli.crypto import decrypt_file; decrypt_file(${JSON.stringify(container)}, ${JSON.stringify(out)}, ${JSON.stringify(password)})`,
    ], { cwd: rootDir })

    const restoredSha = crypto.createHash('sha256')
      .update(await fsp.readFile(out)).digest('hex')
    check('Python 参考实现解出的明文一致', restoredSha === videoSha,
      `${restoredSha.slice(0, 12)} vs ${videoSha.slice(0, 12)}`)

    const pyThumb = execFileSync(py, [
      '-c',
      `import sys,base64\nfrom ske_cli.crypto import decrypt_thumbnail\nd=decrypt_thumbnail(${JSON.stringify(container)}, ${JSON.stringify(password)})\nsys.stdout.write(base64.b64encode(d or b'').decode())`,
    ], { cwd: rootDir }).toString()
    check('Python 参考实现读到同一张封面',
      Buffer.compare(Buffer.from(pyThumb, 'base64'), coverThumb) === 0)
  } else {
    console.log('  note 没有可用的 Python 参考实现，跳过跨端解密比对')
  }

  // --- 3. automatic sampling and the cover differ ------------------------
  const autoThumb = await makeThumbnail(video)
  check('自动抽帧仍然可用', Buffer.isBuffer(autoThumb) && autoThumb.length > 0)
  check('封面与自动抽帧不是同一张',
    !autoThumb || Buffer.compare(autoThumb, coverThumb) !== 0)

  // --- 4. a cover bypasses the generated-preview skip rules -------------
  // A 160x120 source with no cover: the sampler either skips it or produces
  // something tiny; with a cover it must always produce the cover.
  const tinyCover = await makeThumbnail(tinyVideo, { coverPath: cover })
  check('小视频也能挂上自定义封面',
    Buffer.isBuffer(tinyCover) && tinyCover.length === coverThumb.length)

  // --- 5. bad covers fail loudly ----------------------------------------
  let threw = null
  try {
    await makeThumbnail(video, { coverPath: path.join(tmp, 'does-not-exist.png') })
  } catch (err) {
    threw = err
  }
  check('封面不存在时报错而不是静默跳过', !!threw, threw?.message)

  const notImage = path.join(tmp, 'not-an-image.bin')
  await fsp.writeFile(notImage, crypto.randomBytes(4096))
  threw = null
  try {
    await makeThumbnail(video, { coverPath: notImage })
  } catch (err) {
    threw = err
  }
  check('非图片文件报错', !!threw, threw?.message)

  // --- 6. a container written with no cover still reads as "no preview" --
  const bare = path.join(tmp, 'no-cover.ske')
  await encryptFile({ src: video, dst: bare, password, thumbnail: null })
  check('不传封面时 THUMB_LEN = 0',
    (await readThumbnail(fileSource(bare), password)) === null)
} finally {
  await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {})
}

console.log('')
if (failures) {
  console.error(`${checks - failures}/${checks} 项通过, ${failures} 项失败`)
  process.exit(1)
}
console.log(`${checks}/${checks} 项通过`)
