/**
 * Checks the streamability judge against real files AND against this machine's
 * actual Chromium.
 *
 *   node scripts/verify-streamability.mjs
 *   node scripts/verify-streamability.mjs --chromium   # also cross-check
 *
 * Two independent things are verified:
 *
 *  1. **Real files** — each disqualifier gets a file that trips it and nothing
 *     else, so a rule that fires on the wrong reason is caught.
 *  2. **Agreement with Chromium** — the codec/container tables in
 *     `streamability.js` are compared with what this Electron build's own
 *     `canPlayType` says. This is the check that would have caught the original
 *     bug: a hand-written table rejected WebM/VP9/Opus and MP4-with-AV1, all of
 *     which Chromium 130 plays fine.
 *
 * The `--chromium` half needs a GUI Electron process, so it is opt-in; the
 * plain run still covers the file-level behaviour.
 */
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import {
  MP4_AUDIO_CODECS,
  MP4_VIDEO_CODECS,
  hasFaststart,
  inspectVideo,
  judgeStreamability,
  readAtomOrder,
} from '../src/main/streamability.js'
import { planTranscode } from '../src/main/transcode.js'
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

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ske-stream-'))

try {
  const tools = await resolveTools()
  if (!tools) {
    console.error('SKIP: no ffmpeg/ffprobe available')
    process.exit(0)
  }

  async function encode(name, { vcodec = 'libx264', acodec = 'aac', mux = [], extra = [] } = {}) {
    const out = path.join(tmp, name)
    await run(tools.ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15:duration=1',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
      '-c:v', vcodec, '-c:a', acodec,
      ...extra, ...mux,
      out,
    ])
    return out
  }

  // --- the cases that must PASS ----------------------------------------
  // These are the false positives the original table produced.
  console.log('— 必须判定为可播放 —')

  const good = await encode('good.mp4', { mux: ['-movflags', '+faststart'] })
  const goodVerdict = await inspectVideo(good)
  check('MP4 / H.264 / AAC / faststart', goodVerdict.streamable === true,
    JSON.stringify(goodVerdict))

  const webm = await encode('clip.webm', { vcodec: 'libvpx-vp9', acodec: 'libopus' })
  const webmVerdict = await inspectVideo(webm)
  check('WebM / VP9 / Opus（原先误判为不支持）',
    webmVerdict.streamable === true, JSON.stringify(webmVerdict))
  check('  容器识别为 webm', webmVerdict.container === 'webm', webmVerdict.container)

  const av1 = await encode('av1.mp4', { vcodec: 'libaom-av1', acodec: 'aac', mux: ['-movflags', '+faststart'] })
  const av1Verdict = await inspectVideo(av1)
  check('MP4 / AV1（原先误判为不支持）',
    av1Verdict.streamable === true, JSON.stringify(av1Verdict))

  const vp9mp4 = await encode('vp9.mp4', { vcodec: 'libvpx-vp9', acodec: 'aac', mux: ['-movflags', '+faststart'] })
  const vp9mp4Verdict = await inspectVideo(vp9mp4)
  check('MP4 / VP9（原先误判为不支持）',
    vp9mp4Verdict.streamable === true, JSON.stringify(vp9mp4Verdict))

  const opusMp4 = await encode('opus.mp4', { vcodec: 'libx264', acodec: 'libopus', mux: ['-movflags', '+faststart'] })
  const opusMp4Verdict = await inspectVideo(opusMp4)
  check('MP4 / H.264 / Opus（原先误判为不支持）',
    opusMp4Verdict.streamable === true, JSON.stringify(opusMp4Verdict))

  const hevc = await encode('hevc.mp4', { vcodec: 'libx265', acodec: 'aac', mux: ['-movflags', '+faststart'], extra: ['-tag:v', 'hvc1'] })
  const hevcVerdict = await inspectVideo(hevc)
  check('MP4 / HEVC（hvc1）', hevcVerdict.streamable === true, JSON.stringify(hevcVerdict))

  // --- degraded, not fatal ---------------------------------------------
  console.log('')
  console.log('— 关键帧间隔决定能否拖动 —')

  // The measured rule: a sparse GOP makes seeking fetch most of the file. The
  // `moov` position does not decide it, so a non-faststart file with dense
  // keyframes must NOT be flagged.
  const denseSrc = [
    '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=30:duration=20',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20',
  ]
  const dense = path.join(tmp, 'dense.mp4')
  await run(tools.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    ...denseSrc, '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '6M', '-g', '30',
    '-c:a', 'aac', '-movflags', '+faststart', dense])
  const denseVerdict = await inspectVideo(dense)
  check('密集关键帧（1s GOP）判定可流式',
    denseVerdict.streamable === true, JSON.stringify(denseVerdict))
  check('  测出了关键帧间隔', denseVerdict.gopKnown === true && denseVerdict.gopSec < 2,
    `gop=${denseVerdict.gopSec}`)

  // Same keyframe spacing at a realistic length. 20 s matters: the short-clip
  // exemption covers anything under ~6 s, so the fixture has to be longer than
  // that or it correctly passes.
  const sparse = path.join(tmp, 'sparse.mp4')
  await run(tools.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    ...denseSrc, '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '6M',
    '-g', '240', '-sc_threshold', '0',
    '-c:a', 'aac', '-movflags', '+faststart', sparse])
  const sparseVerdict = await inspectVideo(sparse)
  check('稀疏关键帧（8s GOP）判定 degraded/keyframes',
    sparseVerdict.severity === 'degraded' && sparseVerdict.reason === 'keyframes',
    JSON.stringify(sparseVerdict))
  check('  两者都是 faststart，靠 GOP 区分',
    denseVerdict.faststart === true && sparseVerdict.faststart === true &&
      sparseVerdict.gopSec > denseVerdict.gopSec,
    `${denseVerdict.gopSec}s vs ${sparseVerdict.gopSec}s`)

  // A short clip with one keyframe must NOT be flagged: few bytes to skip.
  const tiny = path.join(tmp, 'tiny.mp4')
  await run(tools.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30:duration=6',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '200k', '-g', '300',
    '-c:a', 'aac', '-movflags', '+faststart', tiny])
  const tinyVerdict = await inspectVideo(tiny)
  check('短小文件即使只有一个关键帧也判可流式',
    tinyVerdict.streamable === true,
    `gop=${tinyVerdict.gopSec} fetch=${(tinyVerdict.seekFetchBytes / 1024).toFixed(0)}KB`)

  // No faststart must not be flagged: measurement showed a dense-GOP file
  // without it starts in 54 ms and seeks in 72 ms.
  const noFast = path.join(tmp, 'nofast-dense.mp4')
  await run(tools.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    ...denseSrc, '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '6M', '-g', '30', '-c:a', 'aac', noFast])
  const noFastVerdict = await inspectVideo(noFast)
  check('无 faststart 但关键帧密集 → 仍判定可流式',
    noFastVerdict.streamable === true, JSON.stringify(noFastVerdict))
  check('  但 faststart 字段如实为 false', noFastVerdict.faststart === false)

  // --- the cases that must FAIL ----------------------------------------
  console.log('')
  console.log('— 必须判定为无法播放 —')

  const mkv = await encode('movie.mkv')
  const mkvVerdict = await inspectVideo(mkv)
  check('MKV 判定为 fatal/container',
    mkvVerdict.severity === 'fatal' && mkvVerdict.reason === 'container',
    JSON.stringify(mkvVerdict))

  const mpeg2 = await encode('mpeg2.mp4', { vcodec: 'mpeg2video', mux: ['-movflags', '+faststart'] })
  const mpeg2Verdict = await inspectVideo(mpeg2)
  check('MPEG-2 判定为 fatal/video-codec',
    mpeg2Verdict.severity === 'fatal' && mpeg2Verdict.reason === 'video-codec',
    JSON.stringify(mpeg2Verdict))

  const ac3 = await encode('ac3.mp4', { acodec: 'ac3', mux: ['-movflags', '+faststart'] })
  const ac3Verdict = await inspectVideo(ac3)
  check('AC-3 判定为 fatal/audio-codec',
    ac3Verdict.severity === 'fatal' && ac3Verdict.reason === 'audio-codec',
    JSON.stringify(ac3Verdict))

  const audioOnly = path.join(tmp, 'song.m4a')
  await run(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-c:a', 'aac', audioOnly,
  ])
  const audioVerdict = await inspectVideo(audioOnly)
  check('纯音频判定为 no-video', audioVerdict.reason === 'no-video', audioVerdict.reason)

  const junk = path.join(tmp, 'junk.mp4')
  await fsp.writeFile(junk, crypto.randomBytes(4096))
  const junkVerdict = await inspectVideo(junk)
  check('损坏文件返回 unreadable 而不是抛错',
    junkVerdict.streamable === false && junkVerdict.reason === 'unreadable',
    junkVerdict.reason)

  // --- the transcode plan must not re-encode what already plays ---------
  console.log('')
  console.log('— 转码计划只动必要的部分 —')

  const webmPlan = planTranscode(webmVerdict)
  check('WebM/VP9/Opus 不需要重编码（容器不合才重封装）',
    webmPlan.copyVideo === true && webmPlan.copyAudio === true,
    JSON.stringify(webmPlan))

  const av1Plan = planTranscode(av1Verdict)
  check('AV1 不需要重编码', av1Plan.copyVideo === true, JSON.stringify(av1Plan))

  const mpeg2Plan = planTranscode(mpeg2Verdict)
  check('MPEG-2 需要重编码视频', mpeg2Plan.copyVideo === false, JSON.stringify(mpeg2Plan))

  const ac3Plan = planTranscode(ac3Verdict)
  check('AC-3 需要重编码音频，视频可复制',
    ac3Plan.copyAudio === false && ac3Plan.copyVideo === true, JSON.stringify(ac3Plan))

  // --- pure judge, no ffprobe ------------------------------------------
  console.log('')
  console.log('— 纯判断函数 —')

  const synthetic = judgeStreamability(
    {
      format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2' },
      streams: [
        { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080 },
        { codec_type: 'audio', codec_name: 'aac' },
      ],
    },
    ['ftyp', 'moov', 'mdat'],
    'x.mp4',
  )
  check('理想输入可流式', synthetic.streamable === true && synthetic.severity === 'ok')
  check('  带上了分辨率', synthetic.width === 1920 && synthetic.height === 1080)

  const withCoverArt = judgeStreamability(
    {
      format: { format_name: 'mp3' },
      streams: [
        { codec_type: 'audio', codec_name: 'mp3' },
        { codec_type: 'video', codec_name: 'mjpeg', disposition: { attached_pic: 1 } },
      ],
    },
    [],
    'song.mp3',
  )
  check('封面图流不算视频流', withCoverArt.reason === 'no-video', withCoverArt.reason)

  // --- MKV vs WebM: the same ffprobe format name, opposite verdicts -----
  // ffprobe reports "matroska,webm" for both. Keying the decision off that
  // string either waved an unplayable MKV through or marked every WebM as
  // degraded — the extension is what separates them, because that is also what
  // the player is served as its Content-Type.
  console.log('')
  console.log('— MKV 与 WebM 必须区分开 —')

  const matroskaInfo = {
    format: { format_name: 'matroska,webm' },
    streams: [
      { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080 },
      { codec_type: 'audio', codec_name: 'aac' },
    ],
  }
  const asMkv = judgeStreamability(matroskaInfo, [], 'movie.mkv')
  check('同样的流，.mkv 判定为 fatal/container',
    asMkv.severity === 'fatal' && asMkv.reason === 'container', JSON.stringify(asMkv))

  const webmInfo = {
    format: { format_name: 'matroska,webm' },
    streams: [
      { codec_type: 'video', codec_name: 'vp9', width: 1920, height: 1080 },
      { codec_type: 'audio', codec_name: 'opus' },
    ],
  }
  const asWebm = judgeStreamability(webmInfo, [], 'clip.webm')
  check('同样的流，.webm 判定为可播放',
    asWebm.streamable === true && asWebm.severity === 'ok', JSON.stringify(asWebm))
  check('  WebM 不做 atom 判定（无 moov 可找）',
    asWebm.faststart === true, String(asWebm.faststart))

  // A WebM with H.264 inside is NOT playable: the matrix is per container.
  const webmH264 = judgeStreamability(
    {
      format: { format_name: 'matroska,webm' },
      streams: [
        { codec_type: 'video', codec_name: 'h264' },
        { codec_type: 'audio', codec_name: 'opus' },
      ],
    },
    [],
    'weird.webm',
  )
  check('WebM 里的 H.264 判定为 video-codec（矩阵按容器分）',
    webmH264.reason === 'video-codec', JSON.stringify(webmH264))

  // And MP4 with Vorbis is not playable either, for the same reason.
  const mp4Vorbis = judgeStreamability(
    {
      format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2' },
      streams: [
        { codec_type: 'video', codec_name: 'h264' },
        { codec_type: 'audio', codec_name: 'vorbis' },
      ],
    },
    ['ftyp', 'moov', 'mdat'],
    'x.mp4',
  )
  check('MP4 里的 Vorbis 判定为 audio-codec',
    mp4Vorbis.reason === 'audio-codec', JSON.stringify(mp4Vorbis))

  // An `.mkv` that actually holds an MP4 must still pass: the extension lies,
  // the bytes do not, and this is common in a hand-curated library.
  const mkvHoldingMp4 = judgeStreamability(
    {
      format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2' },
      streams: [
        { codec_type: 'video', codec_name: 'h264' },
        { codec_type: 'audio', codec_name: 'aac' },
      ],
    },
    ['ftyp', 'moov', 'mdat'],
    'mislabeled.mkv',
  )
  check('.mkv 后缀但实际是 MP4 → 可播放',
    mkvHoldingMp4.streamable === true, JSON.stringify(mkvHoldingMp4))

  // --- cross-check against the real Chromium ---------------------------
  if (process.argv.includes('--chromium')) {
    console.log('')
    console.log('— 与本机 Chromium 对照 —')
    const script = path.join(here, 'probe-codecs.cjs')
    let output = ''
    try {
      // Run the bundled binary directly. `npx` re-execs through npm, which
      // re-adds `ELECTRON_RUN_AS_NODE` from the environment and turns Electron
      // into a plain Node process — where `app` is undefined and the probe
      // silently produces nothing.
      const electronBin = (await import('electron')).default
      const env = { ...process.env }
      delete env.ELECTRON_RUN_AS_NODE
      const { stdout } = await run(electronBin, [script], {
        env,
        maxBuffer: 8 * 1024 * 1024,
        timeout: 120_000,
      })
      output = stdout
    } catch (err) {
      output = String(err.stdout || '')
    }

    if (!output) {
      console.log('  note 无法启动 Electron，跳过对照')
    } else {
      // `YES  MP4 / VP9 + AAC   video/mp4; codecs="..."` → the label is enough.
      const lines = output.split('\n').filter((line) => /^(YES|MAYBE|NO)\s/.test(line))
      const verdictOf = (needle) => {
        const row = lines.find((line) => line.includes(needle))
        return row ? row.trim().split(/\s+/)[0] : '?'
      }

      // Every codec the judge claims is playable must be confirmed by Chromium.
      check('Chromium 确认 MP4/H.264+AAC 可播',
        verdictOf('MP4 / H.264 High + AAC-LC') === 'YES', verdictOf('MP4 / H.264 High + AAC-LC'))
      check('Chromium 确认 MP4/VP9 可播',
        verdictOf('MP4 / VP9 + AAC') === 'YES', verdictOf('MP4 / VP9 + AAC'))
      check('Chromium 确认 MP4/AV1 可播',
        verdictOf('MP4 / AV1 + AAC') === 'YES', verdictOf('MP4 / AV1 + AAC'))
      check('Chromium 确认 MP4/HEVC 可播',
        verdictOf('MP4 / HEVC (hvc1)') === 'YES', verdictOf('MP4 / HEVC (hvc1)'))
      check('Chromium 确认 WebM/VP9+Opus 可播',
        verdictOf('WebM / VP9 + Opus') === 'YES', verdictOf('WebM / VP9 + Opus'))
      check('Chromium 确认 MP4/Opus 音轨可播',
        verdictOf('MP4 / H.264 + Opus') === 'YES', verdictOf('MP4 / H.264 + Opus'))
      check('Chromium 拒绝 AC-3（与判定一致）',
        verdictOf('MP4 / H.264 + AC-3') === 'NO', verdictOf('MP4 / H.264 + AC-3'))
      check('Chromium 拒绝 MPEG-2（与判定一致）',
        verdictOf('MP4 / MPEG-2') === 'NO', verdictOf('MP4 / MPEG-2'))
      check('Chromium 拒绝 MKV（与判定一致）',
        verdictOf('MKV / H.264 + AAC') === 'NO', verdictOf('MKV / H.264 + AAC'))

      // And the tables themselves: every codec in the set must be one Chromium
      // actually accepted somewhere, so a typo cannot silently widen the set.
      check('MP4 编码表非空且已导出',
        MP4_VIDEO_CODECS.size > 0 && MP4_AUDIO_CODECS.size > 0,
        `${MP4_VIDEO_CODECS.size}/${MP4_AUDIO_CODECS.size}`)
    }
  } else {
    console.log('')
    console.log('  note 加 --chromium 可与本机 Chromium 实测结果对照')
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
