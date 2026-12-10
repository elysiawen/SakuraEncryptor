/**
 * The encryption format, at the four layers it can be got wrong at.
 *
 * Merged from four scripts that each owned one face of the same format and each
 * carried its own copy of the scaffolding:
 *
 *   verify-container-format.mjs  the bytes: writer, metadata block, reported type
 *   verify-names.mjs             the name cipher: published tokens, round-trips
 *   verify-tags.mjs              the embedded tags the reader parses back out
 *   verify-totp.mjs              the RFC 6238 gate in front of all of it
 *
 * They belong together because they are one contract, not four features. A
 * container is a byte layout that a name was encrypted into and a tag set was
 * written over, and the only way into it is a TOTP code — so a change to any one
 * of them is a change the other three have to survive. Split across four files,
 * a format bump meant four places to remember, and the one you forgot was the
 * one that shipped a file nobody else could open.
 *
 * The sections below are in dependency order: bytes first, then the name that
 * points at them, then what a player reads out of them, then the gate.
 *
 *   node scripts/verify-crypto.mjs
 */
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'

import { MediaRegistry, kindOfMime, mimeFor } from '../src/main/media-router.js'
import {
  encodeMeta,
  parsePrefix,
  readMetaHeader,
  readThumbnail,
  META_HEADER_SIZE,
  META_MAGIC,
  PROBE_SIZE,
} from '../src/main/ske-format.js'
import { decryptName, deriveNameKey, encryptName } from '../src/main/ske-names.js'
import { encryptFile } from '../src/main/ske-writer.js'
import { LocalSource } from '../src/main/sources.js'
import {
  codeAt,
  decodeBase32,
  decodeSecret,
  encodeBase32,
  generateSecret,
  otpauthUri,
  TOTP_DIGITS,
  verifyCode,
} from '../src/main/totp.js'
import { describeTrack, ensureTags, trackName } from '../src/renderer/state/track-tags.js'
import { readAudioTags } from '../src/renderer/utils/audio-tags.js'
import { REPO, suite, threw } from './verify-lib.mjs'

const s = suite('crypto')
const python = s.python()

// ── 四段，按顺序 ──────────────────────────────────────────────────────────
//
// 没有 Python 参考实现时第一段整体跳过：那一段每一句都是在拿这个写入器和
// Python 比，比不出东西的时候让它自己跟自己比，赢了也只证明它同意自己。
// 原来的 verify-container-format.mjs 在这里直接 `done()` 退出；合并之后退出会
// 把后面三段一起带走，所以降级成一句 note，其余的照跑。
if (python) {
  await containerFormat()
} else {
  s.note('没有可用的 Python 参考实现，跨端比对无法进行')
}
await nameCipher()
await audioTags()
await totp()

await s.done()

// ═══ 容器格式 ══════════════════════════════════════════════════════════════
// 防的是「只有一个实现能打开的文件」：Node 写、Python 读、Node 再读，三方必须
// 逐字节一致，否则到了别人的机器上就是一次静默的数据丢失。另外两处曾经真出过
// 事故——元数据块的长度字段被信任成 4 GiB 的分配，以及「名字说 mkv、字节是 mp4」
// 时把名字当真，把一个刚转码好、本来能播的文件交给错误的解复用器。
async function containerFormat() {
  const tmp = await s.tmpDir('crypto')
  const password = 'writer-密码-001'

  /**
   * Run the Python writer; return the container bytes and its path.
   *
   * @param meta `null` for no block at all, otherwise the exact block to write.
   *   Passing a dict here suppresses `store_name`'s own name/mime inference, so
   *   the block is exactly what the caller asked for — which is the point when
   *   the test is about a stored type that disagrees with the name.
   */
  function pythonContainer(meta) {
    const script = `
import json, sys
from pathlib import Path
from ske_cli.crypto import encrypt_file
src = Path(sys.argv[1]); dst = Path(sys.argv[2])
meta = json.loads(sys.argv[3]) if sys.argv[3] else None
encrypt_file(src, dst, "pw", meta=meta, store_name=meta is not None)
`
    const src = path.join(tmp, 'src.bin')
    fs.writeFileSync(src, Buffer.alloc(4096, 7))
    const dst = path.join(tmp, `${crypto.randomUUID()}.ske`)
    execFileSync(python, ['-c', script, src, dst, meta ? JSON.stringify(meta) : ''], {
      cwd: REPO,
      env: { ...process.env, PYTHONPATH: REPO, PYTHONIOENCODING: 'utf-8' },
    })
    return { buffer: fs.readFileSync(dst), file: dst }
  }

  /** A container whose metadata claims exactly `name` and `mime`. */
  function typedContainer({ name, mime, size = 20_000 }) {
    const src = path.join(tmp, `${crypto.randomUUID()}.bin`)
    fs.writeFileSync(src, Buffer.alloc(size, 7))
    const dst = path.join(tmp, `${crypto.randomUUID()}.ske`)
    const script = `
import sys
from pathlib import Path
from ske_cli.crypto import encrypt_file
encrypt_file(
    Path(sys.argv[1]),
    Path(sys.argv[2]),
    "pw",
    meta={"name": sys.argv[3], "mime": sys.argv[4], "size": sys.argv[5]},
)
`
    execFileSync(python, ['-c', script, src, dst, name, mime, String(size)], {
      cwd: REPO,
      env: { ...process.env, PYTHONPATH: REPO, PYTHONIOENCODING: 'utf-8' },
    })
    return fs.readFileSync(dst)
  }

  /** A minimal in-memory source, the shape `readMeta` expects. */
  function sourceOf(buffer) {
    return {
      size: buffer.length,
      async read(offset, length) {
        return buffer.subarray(offset, Math.min(offset + length, buffer.length))
      },
    }
  }

  /** Ask the Python reference to decrypt, so no check is self-referential. */
  function pythonDecrypt(containerPath, outPath, pass) {
    execFileSync(
      python,
      ['-c', `from ske_cli.crypto import decrypt_file; decrypt_file(${JSON.stringify(containerPath)}, ${JSON.stringify(outPath)}, ${JSON.stringify(pass)})`],
      { cwd: REPO, stdio: 'pipe' },
    )
    return fsp.readFile(outPath)
  }

  function pythonThumb(containerPath, pass) {
    const out = execFileSync(
      python,
      ['-c', `import sys,base64\nfrom ske_cli.crypto import decrypt_thumbnail\nd=decrypt_thumbnail(${JSON.stringify(containerPath)}, ${JSON.stringify(pass)})\nsys.stdout.write(base64.b64encode(d or b'').decode())`],
      { cwd: REPO, stdio: 'pipe' },
    )
    return Buffer.from(out.toString(), 'base64')
  }

  async function makeSample(size, name) {
    const filePath = path.join(tmp, name)
    const chunks = []
    for (let written = 0; written < size; written += 65536) {
      chunks.push(crypto.randomBytes(Math.min(65536, size - written)))
    }
    const data = Buffer.concat(chunks)
    await fsp.writeFile(filePath, data)
    return { filePath, data }
  }

  // ── The writer ─────────────────────────────────────────────────────────
  // Node writes, Python reads back, Node reads back. A pass means all three
  // agree byte for byte.

  {
    // Exactly one block: the boundary where the chunker either emits one block or
    // two, and an off-by-one there corrupts every file over 1 MiB.
    const { filePath, data } = await makeSample(1024 * 1024, 'w-block.bin')
    const container = path.join(tmp, 'w-block.ske')

    await encryptFile({ src: filePath, dst: container, password, meta: null })
    const stat = await fsp.stat(container)

    // 55 header + 22 options + 22 empty envelope + 1 block of (plain + 16 tag)
    s.check('单块容器尺寸', stat.size === 99 + data.length + 16, `${stat.size}`)

    const decoded = await pythonDecrypt(container, path.join(tmp, 'w-block.out'), password)
    s.check('单块 Python 解出字节一致', decoded.equals(data))

    const registry = new MediaRegistry()
    const info = await registry.open({ target: container, password, name: 'w-block.bin' })
    s.check('单块 Node 读回尺寸', info.size === data.length, `${info.size}`)
    await registry.closeAll()
  }

  {
    const { filePath, data } = await makeSample(2_400_000, 'w-multi.bin')
    const container = path.join(tmp, 'w-multi.ske')
    const thumbnail = crypto.randomBytes(3000)

    let progressCalls = 0
    let lastProcessed = 0
    await encryptFile({
      src: filePath,
      dst: container,
      password,
      thumbnail,
      meta: null,
      onProgress: (processed) => {
        progressCalls += 1
        lastProcessed = processed
      },
    })

    const stat = await fsp.stat(container)
    s.check('多块容器尺寸', stat.size === 99 + 3000 + 16 + data.length + 3 * 16, `${stat.size}`)
    s.check('进度回调被调用', progressCalls === 3, `${progressCalls}`)
    s.check('进度累计到文件大小', lastProcessed === data.length, `${lastProcessed}`)

    const decoded = await pythonDecrypt(container, path.join(tmp, 'w-multi.out'), password)
    s.check('多块 Python 解出字节一致', decoded.equals(data))

    const thumb = pythonThumb(container, password)
    s.check('缩略图可被 Python 解密', thumb.equals(thumbnail), `${thumb.length} vs ${thumbnail.length}`)

    const source = new LocalSource(container)
    await source.open()
    const nodeThumb = await readThumbnail(source, password)
    await source.close()
    s.check('缩略图可被 Node 解密', !!nodeThumb && nodeThumb.equals(thumbnail))
  }

  {
    const filePath = path.join(tmp, 'w-empty.bin')
    await fsp.writeFile(filePath, Buffer.alloc(0))
    const container = path.join(tmp, 'w-empty.ske')

    await encryptFile({ src: filePath, dst: container, password, meta: null })
    const stat = await fsp.stat(container)
    s.check('空容器为 99 字节', stat.size === 99, `${stat.size}`)

    const decoded = await pythonDecrypt(container, path.join(tmp, 'w-empty.out'), password)
    s.check('空容器 Python 解出 0 字节', decoded.length === 0)

    // And the default: an empty file still gets a metadata block, so the container
    // is 99 + 21 + META_LEN with no body at all.
    const withMeta = path.join(tmp, 'w-empty-meta.ske')
    await encryptFile({ src: filePath, dst: withMeta, password })
    const metaStat = await fsp.stat(withMeta)
    s.check('空容器带元数据仍可解', metaStat.size > 99, `${metaStat.size}`)
    const metaDecoded = await pythonDecrypt(withMeta, path.join(tmp, 'w-empty-meta.out'), password)
    s.check('空容器带元数据 Python 解出 0 字节', metaDecoded.length === 0)
  }

  {
    const { filePath } = await makeSample(3_000_000, 'w-cancel.bin')
    const container = path.join(tmp, 'w-cancel.ske')
    const controller = new AbortController()

    const error = await threw(() =>
      encryptFile({
        src: filePath,
        dst: container,
        password,
        signal: controller.signal,
        onProgress: () => controller.abort(),
      }),
    )
    s.check('取消时抛出', !!error && /取消/.test(error.message), error?.message)

    const exists = await fsp.stat(container).then(() => true).catch(() => false)
    s.check('取消后不留半成品', !exists)
  }

  {
    const { filePath } = await makeSample(2048, 'w-pass.bin')
    const container = path.join(tmp, 'w-pass.ske')
    await encryptFile({ src: filePath, dst: container, password })

    const registry = new MediaRegistry()
    const error = await threw(() =>
      registry.open({ target: container, password: 'wrong', name: 'w-pass.bin' }),
    )
    s.check('写入的容器拒绝错误密码', !!error && /Wrong password/i.test(error.message))
    await registry.closeAll()
  }

  // ── The metadata block ─────────────────────────────────────────────────
  // Three writers produce containers — Python (`ske_cli`), the browser
  // (`ske_web`), and the desktop app through the browser's writer. A block that
  // one writes and another cannot read is worse than no block at all: the name
  // would silently come back wrong, or the body offset would be miscomputed and
  // the file would play as noise.

  {
    const { buffer } = pythonContainer(null)
    s.check('a container without metadata has no block', buffer.length > 0)
    // Body starts right after the fixed probe when there is no preview and no
    // metadata: 55 + 22 + 22.
    const prefix = parsePrefix(buffer.subarray(0, PROBE_SIZE))
    s.check('and the body offset is the probe size', prefix.bodyOffset === PROBE_SIZE, `${prefix.bodyOffset}`)
    // And the byte where a metadata block would start is body ciphertext, not
    // the magic.
    const at = buffer.subarray(PROBE_SIZE, PROBE_SIZE + META_MAGIC.length)
    s.check('no magic where a block would start', !at.equals(META_MAGIC))
  }

  {
    const { buffer } = pythonContainer({ name: '我的电影.mkv', mime: 'video/x-matroska', size: '4096' })
    const head = await readMetaHeader(sourceOf(buffer), buffer.subarray(0, PROBE_SIZE))
    s.check('the desktop reader finds the block Python wrote', head !== null)
    if (head) {
      s.check('block length covers header and payload', head.blockLen === META_HEADER_SIZE + head.len, `${head.blockLen}`)
      // The block must end exactly where the body begins.
      const prefix = parsePrefix(buffer.subarray(0, PROBE_SIZE), head.blockLen)
      s.check('the block ends where the body begins', prefix.bodyOffset === head.offset + head.blockLen, `${prefix.bodyOffset}`)
    }
  }

  {
    const { file } = pythonContainer({ name: '电影.mkv', mime: 'video/x-matroska', size: '4096' })
    // Python reports the offset it wrote; the desktop must compute the same one.
    const out = execFileSync(
      python,
      ['-c', `import sys\nfrom ske_cli.crypto import _read_prefix\nwith open(sys.argv[1], 'rb') as f:\n    print(_read_prefix(f).body_offset)`, file],
      { cwd: REPO, env: { ...process.env, PYTHONPATH: REPO, PYTHONIOENCODING: 'utf-8' }, encoding: 'utf8' },
    )
    const pythonOffset = Number(out.trim())
    s.check('Python reports a sane body offset', Number.isInteger(pythonOffset) && pythonOffset > PROBE_SIZE, `${pythonOffset}`)
  }

  {
    const a = encodeMeta({ name: 'x.mkv', mime: 'video/x-matroska' })
    const b = encodeMeta({ mime: 'video/x-matroska', name: 'x.mkv' })
    s.check('encodeMeta sorts keys so the bytes are stable', a.equals(b))
    // Matches the Python writer: sorted, no spaces, UTF-8.
    s.check(
      'and the encoding matches Python',
      a.toString('utf8') === '{"mime":"video/x-matroska","name":"x.mkv"}',
      a.toString('utf8'),
    )
    s.check('encodeMeta of nothing writes nothing', encodeMeta(null).length === 0 && encodeMeta({}).length === 0)
  }

  {
    // Hand-build a header whose metadata length claims 4 GiB. A reader that
    // trusts it would try to allocate that much.
    const { buffer } = pythonContainer(null)
    const probe = buffer.subarray(0, PROBE_SIZE)
    const forged = Buffer.concat([
      probe,
      META_MAGIC,
      Buffer.alloc(12, 1),
      Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff]),
      Buffer.alloc(64),
    ])
    const error = await threw(() => readMetaHeader(sourceOf(forged), forged.subarray(0, PROBE_SIZE)))
    s.check('an oversized length is refused before allocating', !!error && /too large/.test(error.message), error?.message)
  }

  {
    const { buffer } = pythonContainer({ name: 'a.bin', mime: 'application/octet-stream', size: '4096' })
    const cut = buffer.subarray(0, PROBE_SIZE + 8) // magic only, no length
    const error = await threw(() => readMetaHeader(sourceOf(cut), cut.subarray(0, PROBE_SIZE)))
    s.check('a truncated block is an error, not silence', !!error && /Truncated/.test(error.message), error?.message)
  }

  // ── The type a container reports ───────────────────────────────────────
  // Two things can go wrong with the type, and they pull in opposite directions:
  //
  //   a name that lost its extension   → the name answers nothing, so the stored
  //                                      type has to be consulted
  //   a name that disagrees with bytes → the name answers *wrongly* (a transcoded
  //                                      `.mkv` whose body is MP4), so the stored
  //                                      type has to win
  //
  // Both end in the same rule — stored type first, name as the fallback — which
  // is why they are checked together.

  {
    // A name with no extension yields no type, which is the whole problem.
    s.check('a nameless file has no type', mimeFor('movie') === 'application/octet-stream', mimeFor('movie'))
    s.check('and octet-stream is not a kind', kindOfMime('application/octet-stream') === 'other')

    // A stored type does answer.
    s.check('kindOfMime maps a stored type to a kind',
      kindOfMime('video/x-matroska') === 'video'
        && kindOfMime('audio/flac') === 'audio'
        && kindOfMime('image/jpeg') === 'image'
        && kindOfMime('text/plain') === 'other'
        && kindOfMime('') === 'other')
  }

  {
    // Written as a video, then stored under a name with no extension.
    const bytes = pythonContainer({ name: 'real-movie.mkv', mime: 'video/x-matroska', size: '4096' }).buffer
    const file = path.join(tmp, 'nameless')
    fs.writeFileSync(file, bytes)

    const registry = new MediaRegistry()
    const info = await registry.open({ target: file, password: 'pw', name: 'nameless' })
    try {
      const stored = await registry.metadata(info.id)
      s.check('the block is readable', !!stored)
      s.check('the stored type survives a nameless container', stored?.mime === 'video/x-matroska', stored?.mime)
      s.check('and it maps to a playable kind', kindOfMime(stored?.mime) === 'video')
    } finally {
      await registry.close(info.id)
    }
  }

  {
    // Written with no block: there is nothing to fall back on, and the probe must
    // not invent a kind for it.
    const { buffer } = pythonContainer(null)
    const file = path.join(tmp, 'nameless-no-meta')
    fs.writeFileSync(file, buffer)

    const registry = new MediaRegistry()
    const info = await registry.open({ target: file, password: 'pw', name: 'nameless-no-meta' })
    try {
      const stored = await registry.metadata(info.id)
      s.check('no block means nothing to fall back on', stored === null)
      s.check('and the answer stays honest', kindOfMime(info.mime) === 'other', info.mime)
    } finally {
      await registry.close(info.id)
    }
  }

  {
    // The real disagreement: an `.mkv` name over MP4 bytes. This is what a
    // transcode of a `.mkv` produces — the user's name is preserved, the body is
    // rewritten. Preferring the name handed a Matroska demuxer an MP4 and the file
    // would not play, which is the worst outcome for a file the app itself had
    // just converted so that it *would* play.
    s.check('the name still claims matroska', mimeFor('recording.mkv') === 'video/x-matroska')

    const file = path.join(tmp, 'transcoded-mkv.ske')
    fs.writeFileSync(file, typedContainer({ name: 'recording.mkv', mime: 'video/mp4' }))

    const registry = new MediaRegistry()
    const info = await registry.open({ target: file, password: 'pw', name: 'recording.mkv' })
    try {
      s.check('a transcoded mkv is served as the mp4 it actually is', info.mime === 'video/mp4', `got ${info.mime}`)
    } finally {
      await registry.close(info.id)
    }
  }

  {
    // The original reason the fallback existed, and it must keep working: no
    // extension at all, so the stored type is the only information available.
    const file = path.join(tmp, 'nameless-typed.ske')
    fs.writeFileSync(file, typedContainer({ name: 'nameless', mime: 'video/x-matroska' }))

    const registry = new MediaRegistry()
    const info = await registry.open({ target: file, password: 'pw', name: 'nameless' })
    try {
      s.check('a nameless container still falls back to its stored type', info.mime === 'video/x-matroska', info.mime)
    } finally {
      await registry.close(info.id)
    }
  }

  {
    // An agreeing name and type are left alone — the stored type is a claim and
    // the name is also a claim, so there is nothing to decide.
    const file = path.join(tmp, 'cover-type.ske')
    fs.writeFileSync(file, typedContainer({ name: 'cover.jpg', mime: 'image/jpeg', size: 5000 }))

    const registry = new MediaRegistry()
    const info = await registry.open({ target: file, password: 'pw', name: 'cover.jpg' })
    try {
      s.check('an agreeing name and type are left alone', info.mime === 'image/jpeg', info.mime)
    } finally {
      await registry.close(info.id)
    }
  }
}

// ═══ 名称加密 ══════════════════════════════════════════════════════════════
// 防的是「树重建不出来」和「密码错了却吐出乱码」这两件事：名字的 token 是确定
// 性的（同名必须同 token），所以目录能在不读正文的情况下重建；而错误密码必须
// 硬失败，不能安静地返回一串 mojibake 让人以为文件坏了。参考向量取自
// docs/SKE-FORMAT.md §10，由 Python 实现产出，两边必须给出同一串字符。
async function nameCipher() {
  // Reference vectors: password `sakura-pass`, produced by the Python reference.
  const key = deriveNameKey('sakura-pass')
  const vectors = [
    ['hello.mp4', '-WDapQ3GsjxJfy6fEt-tJuO1fQSTvy6RgA'],
    ['视频 测试.mkv', 'eaIwIMB5_6rIsHX-E9ylPnPDHCs2SH8ac7ZOiZ7zCk_b'],
    ['樱花', 'd60HIehZAmgeaRpqWbNNYSvR13deXw'],
    ['a', '8F07rQb78nknIdjJwUquKi0'],
  ]

  const eq = (label, actual, expected) =>
    s.check(label, actual === expected, `got:      ${actual}\nexpected: ${expected}`)

  for (const [plain, token] of vectors) {
    eq(`加密 ${plain}`, encryptName(plain, key), token)
    eq(`解密 ${token}`, decryptName(token, key), plain)
  }

  // Round-trip anything real-world shaped, including names a naive parser breaks on.
  const samples = [
    'a',
    'Movie.2024.2160p.HDR.mkv',
    '带 空格 的名字.mp4',
    'emoji-🌸-file.png',
    'dots...and---dashes.flac',
    'UPPER_lower-123.avi',
    '0',
    'x'.repeat(200),
  ]

  const roundTripKey = deriveNameKey('另一个密码-🌸')
  for (const name of samples) {
    eq(`往返 ${name.slice(0, 24)}`, decryptName(encryptName(name, roundTripKey), roundTripKey), name)
  }

  // Determinism is the contract that makes the tree rebuildable.
  eq('同名同 token', encryptName('same.mp4', key), encryptName('same.mp4', key))

  // A wrong key must fail closed rather than return mojibake.
  const wrongKey = await threw(() => decryptName(vectors[0][1], deriveNameKey('wrong-password')))
  s.check('错误密码未导致解密失败', !!wrongKey, '错误密码解出了内容，说明校验没有生效')
}

// ═══ 标签 ══════════════════════════════════════════════════════════════════
// 防的是「播放器里的歌名和封面丢了」：四种容器（mp3 / flac / ogg / m4a）各用一套
// 完全不同的布局写同一组值，而读取端只有一条路径。每种格式都造一个最小文件，用
// 尊重 Range 和不尊重 Range 的服务器各发一遍——真实服务器两种都有，而只在第一种
// 下能读的解析器会在某些网盘上显示成文件名。另外 id3v2.3 里那个 encoding-0 的
// GBK 标题是当年中文打标工具真的写出来的东西，它必须还能读成「晴天」。
async function audioTags() {
  // ── Byte builders ──────────────────────────────────────────────────

  const cat = (...parts) => Buffer.concat(parts)

  function be32(value) {
    const out = Buffer.alloc(4)
    out.writeUInt32BE(value)
    return out
  }

  function le32(value) {
    const out = Buffer.alloc(4)
    out.writeUInt32LE(value)
    return out
  }

  function syncsafe(value) {
    return Buffer.from([(value >> 21) & 0x7f, (value >> 14) & 0x7f, (value >> 7) & 0x7f, value & 0x7f])
  }

  function nulText(text, encoding = 'utf8') {
    return cat(Buffer.from(text, encoding), Buffer.alloc(1))
  }

  /** 1 KiB of JPEG-ish bytes: enough to exercise the payload plumbing. */
  function fakeJpeg() {
    const body = Buffer.alloc(1024, 0x5a)
    body[0] = 0xff
    body[1] = 0xd8
    body[body.length - 2] = 0xff
    body[body.length - 1] = 0xd9
    return body
  }

  // ── ID3v2.3 ────────────────────────────────────────────────────────

  function id3Frame(id, body) {
    const head = Buffer.alloc(10)
    head.write(id, 0, 'latin1')
    head.writeUInt32BE(body.length, 4)
    return cat(head, body)
  }

  function id3Apic(mime, picture) {
    return cat(Buffer.from([0]), nulText(mime, 'latin1'), Buffer.from([3]), Buffer.from([0]), picture)
  }

  function id3File({ title, artists, album, picture }) {
    const frames = cat(
      // Encoding 0 carrying GBK: what Chinese taggers actually wrote.
      id3Frame('TIT2', cat(Buffer.from([0]), Buffer.from(title, 'latin1'))),
      id3Frame('TPE1', cat(Buffer.from([0]), nulText(artists, 'latin1'))),
      id3Frame('TALB', cat(Buffer.from([3]), nulText(album))),
      id3Frame('APIC', id3Apic('image/jpeg', picture)),
    )
    const header = cat(Buffer.from('ID3', 'latin1'), Buffer.from([3, 0, 0]), syncsafe(frames.length + 512))
    return cat(header, frames, Buffer.alloc(512))
  }

  // ── FLAC ───────────────────────────────────────────────────────────

  function flacBlock(type, last, body) {
    const head = Buffer.from([(last ? 0x80 : 0) | type, (body.length >> 16) & 0xff, (body.length >> 8) & 0xff, body.length & 0xff])
    return cat(head, body)
  }

  function flacPicture(mime, description, picture) {
    return cat(
      be32(3),
      be32(mime.length),
      Buffer.from(mime, 'latin1'),
      be32(Buffer.byteLength(description, 'utf8')),
      Buffer.from(description, 'utf8'),
      Buffer.alloc(16),
      be32(picture.length),
      picture,
    )
  }

  function vorbisComment(entries) {
    const vendor = Buffer.from('ske-verify', 'utf8')
    const parts = [le32(vendor.length), vendor, le32(entries.length)]
    for (const [key, value] of entries) {
      const entry = Buffer.from(`${key}=${value}`, 'utf8')
      parts.push(le32(entry.length), entry)
    }
    return cat(...parts)
  }

  function flacFile({ title, artists, album, picture }) {
    const streaminfo = cat(Buffer.from([0x10, 0x00, 0x10, 0x00]), Buffer.alloc(30))
    const comments = vorbisComment([
      ['TITLE', title],
      ...artists.map((artist) => ['ARTIST', artist]),
      ['ALBUM', album],
    ])
    return cat(
      Buffer.from('fLaC', 'latin1'),
      flacBlock(0, false, streaminfo),
      flacBlock(4, false, comments),
      flacBlock(6, true, flacPicture('image/jpeg', 'cover', picture)),
    )
  }

  // ── Ogg / Vorbis ───────────────────────────────────────────────────

  function oggPage({ headerType, sequence, lacing, body }) {
    const head = Buffer.alloc(27)
    head.write('OggS', 0, 'latin1')
    head[5] = headerType
    head.writeBigUInt64LE(0n, 6)
    head.writeUInt32LE(1, 14)
    head.writeUInt32LE(sequence, 18)
    head[26] = lacing.length
    return cat(head, Buffer.from(lacing), body)
  }

  function oggFile({ title, artists, album, picture }) {
    const identification = cat(Buffer.from([1]), Buffer.from('vorbis', 'latin1'), Buffer.alloc(23))
    const base64 = flacPicture('image/jpeg', 'cover', picture).toString('base64')
    const packet = cat(
      Buffer.from([3]),
      Buffer.from('vorbis', 'latin1'),
      vorbisComment([
        ['TITLE', title],
        ...artists.map((artist) => ['ARTIST', artist]),
        ['ALBUM', album],
        ['METADATA_BLOCK_PICTURE', base64],
      ]),
      Buffer.from([1]),
    )

    // The comment header is pushed past one page boundary on purpose: a picture
    // rides inside it, so real files split it across pages exactly like this.
    const split = 510
    if (packet.length <= split) throw new Error('comment packet too small to span pages')

    const rest = packet.subarray(split)
    const lacing = []
    for (let offset = 0; offset < rest.length; offset += 255) lacing.push(Math.min(255, rest.length - offset))
    if (rest.length % 255 === 0) lacing.push(0)

    return cat(
      oggPage({ headerType: 0x02, sequence: 0, lacing: [identification.length], body: identification }),
      oggPage({ headerType: 0x00, sequence: 1, lacing: [255, 255], body: packet.subarray(0, split) }),
      oggPage({ headerType: 0x01, sequence: 2, lacing, body: rest }),
    )
  }

  // ── MP4 / M4A ──────────────────────────────────────────────────────

  function box(type, ...payload) {
    const body = cat(...payload)
    const head = Buffer.alloc(8)
    head.writeUInt32BE(body.length + 8)
    head.write(type, 4, 'latin1')
    return cat(head, body)
  }

  function dataBox(flags, payload) {
    return box('data', be32(flags), Buffer.alloc(4), payload)
  }

  function m4aFile({ title, artist, album, picture }) {
    const ilst = box(
      'ilst',
      box('\u00a9nam', dataBox(1, Buffer.from(title, 'utf8'))),
      box('\u00a9ART', dataBox(1, Buffer.from(artist, 'utf8'))),
      box('\u00a9alb', dataBox(1, Buffer.from(album, 'utf8'))),
      box('covr', dataBox(13, picture)),
    )
    // `moov` last: the layout every encoder that writes metadata after the audio
    // produces, and the reason the reader cannot stop at "first 256 KiB".
    return cat(
      box('ftyp', Buffer.from('M4A ', 'latin1'), be32(0), Buffer.from('M4A isom', 'latin1')),
      box('mdat', Buffer.alloc(4096, 0x11)),
      box('moov', box('udta', box('meta', Buffer.alloc(4), ilst))),
    )
  }

  // ── Server ─────────────────────────────────────────────────────────

  function serve(files, honourRange) {
    const server = http.createServer((req, res) => {
      const name = decodeURIComponent(new URL(req.url, 'http://h').pathname.slice(1))
      const body = files[name]
      if (!body) {
        res.writeHead(404).end()
        return
      }

      const range = req.headers.range
      const match = honourRange && range && /bytes=(\d*)-(\d*)/.exec(range)
      if (match) {
        const start = match[1] ? Number(match[1]) : 0
        const end = match[2] ? Math.min(Number(match[2]), body.length - 1) : body.length - 1
        if (start >= body.length) {
          res.writeHead(416, { 'Content-Range': `bytes */${body.length}` }).end()
          return
        }
        res.writeHead(206, {
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${body.length}`,
          'Content-Length': end - start + 1,
          'Content-Type': 'application/octet-stream',
        })
        res.end(body.subarray(start, end + 1))
        return
      }

      res.writeHead(200, { 'Content-Length': body.length, 'Content-Type': 'application/octet-stream' })
      res.end(body)
    })

    return new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
    })
  }

  // ── Cases ──────────────────────────────────────────────────────────

  const picture = fakeJpeg()
  // 晴 and 天 in GBK: an id3v2.3 encoding-0 tag as written by older Chinese tools.
  const gbkTitle = Buffer.from([0xc7, 0xe7, 0xcc, 0xec]).toString('latin1')

  const cases = [
    {
      name: 'id3.mp3',
      body: id3File({ title: gbkTitle, artists: 'A\0B', album: '专辑', picture }),
      expected: { title: '晴天', artist: 'A / B', album: '专辑', cover: picture },
    },
    {
      name: 'tags.flac',
      body: flacFile({ title: 'FLAC 标题', artists: ['一号', '二号'], album: 'FLAC 专辑', picture }),
      expected: { title: 'FLAC 标题', artist: '一号 / 二号', album: 'FLAC 专辑', cover: picture },
    },
    {
      name: 'tags.ogg',
      body: oggFile({ title: 'Ogg 标题', artists: ['Ogg 艺术家'], album: 'Ogg 专辑', picture }),
      expected: { title: 'Ogg 标题', artist: 'Ogg 艺术家', album: 'Ogg 专辑', cover: picture },
    },
    {
      name: 'tags.m4a',
      body: m4aFile({ title: 'M4A 标题', artist: 'M4A 艺术家', album: 'M4A 专辑', picture }),
      expected: { title: 'M4A 标题', artist: 'M4A 艺术家', album: 'M4A 专辑', cover: picture },
    },
  ]

  const eq = (label, actual, expected) =>
    s.check(label, actual === expected, `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`)

  async function coverBytes(url) {
    const res = await fetch(url)
    return Buffer.from(await res.arrayBuffer())
  }

  async function run(honourRange) {
    const files = Object.fromEntries(cases.map((item) => [item.name, item.body]))
    const { server, port } = await serve(files, honourRange)

    try {
      for (const item of cases) {
        const label = `${honourRange ? 'Range' : '整段'} ${item.name}`
        const tags = await readAudioTags(`http://127.0.0.1:${port}/${item.name}`)

        eq(`${label} title`, tags.title, item.expected.title)
        eq(`${label} artist`, tags.artist, item.expected.artist)
        eq(`${label} album`, tags.album, item.expected.album)
        eq(`${label} cover 类型`, typeof tags.cover, 'string')

        if (!tags.cover) {
          s.check(`${label} cover`, false, '未提取到封面')
        } else {
          const actual = await coverBytes(tags.cover)
          s.check(`${label} cover 字节`, actual.equals(item.expected.cover), `got ${actual.length}B`)
          URL.revokeObjectURL(tags.cover)
        }

        // What the interface shows: tag values first, file name only as a gap.
        const url = `http://127.0.0.1:${port}/${item.name}`
        await ensureTags(url)
        const shown = describeTrack(url, item.name)
        eq(`${label} 显示歌名`, shown.title, item.expected.title)
        eq(`${label} 显示副标题`, shown.byline, `${item.expected.artist} · ${item.expected.album}`)
      }

      // A file without tags keeps the file name, minus the extension.
      const plain = describeTrack(`http://127.0.0.1:${port}/missing.mp3`, '晴天.mp3')
      eq('无标签时回退文件名', plain.title, '晴天')
      eq('无标签时没有副标题', plain.byline, '')
      eq('文件名去扩展名', trackName('track.01.flac'), 'track.01')
      eq('无扩展名保持不变', trackName('没有点'), '没有点')
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  }

  await run(true)
  await run(false)
}

// ═══ TOTP ══════════════════════════════════════════════════════════════════
// 防的是「把自己锁在门外」：这道门是锁着的应用和媒体库之间唯一的东西，密钥一旦
// 和别的验证器算出不同的码，用户就永久进不去了。所以 codeAt 是对着 RFC 6238
// 附录 B 的公开值验的，不是对着自己验的；Base32 那一组是用户唯一能手工输入的
// 形式，所以小写、空格、`=` 填充都要认，非字母表字符必须拒绝而不是猜。
async function totp() {
  // RFC 6238 appendix B, HMAC-SHA1: the 8-digit values truncated to our 6.
  const SECRET = Buffer.from('12345678901234567890', 'ascii')
  const VECTORS = [
    [59_000, '287082'],
    [1_111_111_109_000, '081804'],
    [1_111_111_111_000, '050471'],
    [1_234_567_890_000, '005924'],
    [2_000_000_000_000, '279037'],
    [20_000_000_000_000, '353130'],
  ]

  for (const [millis, expected] of VECTORS) {
    const actual = codeAt(SECRET, millis)
    s.check(`RFC 向量 ${millis}`, actual === expected, `got ${actual}, expected ${expected}`)
  }

  // Base32 is the only form a user can type into an authenticator by hand.
  const same = (actual, expected) => !!actual && Buffer.isBuffer(actual) && actual.equals(expected)

  const base32 = encodeBase32(SECRET)
  s.check('Base32 编码', base32 === 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', base32)
  s.check('Base32 解码还原密钥', same(decodeBase32(base32), SECRET))
  s.check('Base32 容忍小写和空格', same(decodeBase32('gezd gnbv gy3t qojq gezd gnbv gy3t qojq'), SECRET))
  s.check('Base32 容忍 = 填充', same(decodeBase32('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ=='), SECRET))
  s.check('Base32 拒绝非字母表字符', decodeBase32('GEZD1NBV') === null, `${decodeBase32('GEZD1NBV')}`)

  // What an authenticator app offers to copy can be either form.
  s.check('decodeSecret 接受裸 Base32', same(decodeSecret(base32), SECRET))
  s.check('decodeSecret 接受 otpauth uri', same(decodeSecret(otpauthUri(base32)), SECRET))
  s.check(
    'decodeSecret 接受手写的 otpauth uri',
    same(decodeSecret('otpauth://totp/Sakura%20Encryptor:app?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=x'), SECRET),
  )
  s.check('decodeSecret 拒绝非 Base32 输入', decodeSecret('not base32!') === null, `${decodeSecret('not base32!')}`)

  // A generated secret is usable, and only the current step passes.
  const fresh = generateSecret()
  s.check('生成的密钥是 160 位', fresh.length === 20, `${fresh.length}`)
  s.check('生成的密钥能往返 Base32', same(decodeBase32(encodeBase32(fresh)), fresh))

  const now = 1_700_000_000_000
  const current = codeAt(fresh, now)
  s.check('码长等于 TOTP_DIGITS', current.length === TOTP_DIGITS, `${current.length}`)
  s.check('当前周期的码通过', verifyCode(fresh, current, now))
  s.check('两端空格不影响校验', verifyCode(fresh, ` ${current} `, now))
  s.check('上一周期的码必须失败', !verifyCode(fresh, codeAt(fresh, now - 30_000), now))
  s.check('下一周期的码必须失败', !verifyCode(fresh, codeAt(fresh, now + 30_000), now))
  s.check('位数不足必须失败', !verifyCode(fresh, '12345', now))
}
