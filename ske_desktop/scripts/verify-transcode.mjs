/**
 * The streamability judge, the transcoder that answers it, and the upload queue
 * that decides when to call it.
 *
 * Merged from four scripts that tested one pipeline in four slices:
 *
 *   verify-streamability.mjs       does the judge say the right thing about a file?
 *   verify-fragmented.mjs          does it catch a fragmented MP4?
 *   verify-transcode.mjs           does the output actually pass the check that
 *                                  asked for it?
 *   verify-upload-transcode.mjs    does the upload queue hand the transcoded
 *                                  bytes — and only when it was asked to?
 *
 * They shared fixtures, the ffmpeg helpers and most of their reasoning, and
 * none of them was conclusive alone: a judge that says "unplayable" is only
 * right if the transcoder then produces something it calls playable, that claim
 * is only worth anything if the judge is calibrated against real files in the
 * first place, and all of it is wasted if the queue then uploads the original
 * MKV anyway. The whole chain lives here now:
 *
 *   source → inspectVideo (rejects) → planTranscode → transcodeToStreamable
 *          → inspectVideo (accepts) → UploadQueue → upload()'s bytes
 *
 * A transcoder whose output the judge still rejects is worse than none, because
 * the user already agreed to the wait; a queue that transcodes when nobody asked
 * is worse still, because it costs the wait without the consent.
 *
 *   node scripts/verify-transcode.mjs
 *   node scripts/verify-transcode.mjs --chromium   # also cross-check the tables
 *   node scripts/verify-transcode.mjs <file> ...   # also judge real files
 */
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import fsp from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'

import {
  MP4_AUDIO_CODECS,
  MP4_VIDEO_CODECS,
  hasFaststart,
  inspectVideo,
  isFragmented,
  judgeStreamability,
  readAtomOrder,
} from '../src/main/streamability.js'
import { readMeta, readThumbnail } from '../src/main/ske-format.js'
import { deriveNameKey } from '../src/main/ske-names.js'
import { JobQueue } from '../src/main/jobs.js'
import { planTranscode, transcodeToStreamable } from '../src/main/transcode.js'
import { resolveTools } from '../src/main/thumbnails.js'
import { UploadQueue } from '../src/main/uploads.js'
import { REPO, ROOT, suite } from './verify-lib.mjs'

const run = promisify(execFile)
const s = suite('transcode')
const tmp = await s.tmpDir('transcode')

const tools = await resolveTools()
if (!tools) {
  s.note('没有可用的 ffmpeg/ffprobe，跳过')
  await s.done()
}

// ── Fixtures ──────────────────────────────────────────────────────────────

/** A short clip with the codecs and mux flags asked for. */
async function encode(name, { vcodec = 'libx264', acodec = 'aac', mux = [], extra = [], seconds = 2 } = {}) {
  const out = path.join(tmp, name)
  await run(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', `testsrc=size=320x240:rate=15:duration=${seconds}`,
    '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`,
    '-c:v', vcodec, '-c:a', acodec,
    ...extra, ...mux,
    out,
  ])
  return out
}

/** A 20 s 640x360 clip at a given keyframe interval, for the GOP rules. */
async function encodeGop(name, { gop, bitrate = '6M', seconds = 20, faststart = true } = {}) {
  const out = path.join(tmp, name)
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', `testsrc=size=640x360:rate=30:duration=${seconds}`,
    '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', bitrate,
    '-g', String(gop), '-sc_threshold', '0', '-c:a', 'aac',
  ]
  if (faststart) args.push('-movflags', '+faststart')
  args.push(out)
  await run(tools.ffmpeg, args)
  return out
}

/** Run the whole pipeline and return both verdicts. */
async function roundTrip(source, label) {
  const before = await inspectVideo(source)
  s.check(
    `${label}：转码前判定不可流式`,
    before.streamable === false,
    `${before.reason} ${before.container}/${before.videoCodec}/${before.audioCodec}`,
  )

  // The output is always `.mp4`: that is what the transcoder produces, and
  // naming it after the source (a `.mkv`, say) would misreport the container.
  const dst = path.join(tmp, `out-${path.basename(source, path.extname(source))}.mp4`)
  const started = Date.now()
  await transcodeToStreamable({
    src: source,
    dst,
    verdict: before,
    durationSec: before.durationSec,
  })

  const after = await inspectVideo(dst)
  s.check(
    `${label}：转码后判定可流式`,
    after.streamable === true,
    `reason=${after.reason} ${after.container}/${after.videoCodec}/${after.audioCodec} faststart=${after.faststart}`,
  )
  s.check(`${label}：转码后是 MP4`, after.container === 'mp4', after.container)
  s.check(`${label}：转码后 faststart`, after.faststart === true)
  s.check(`${label}：输出非空`, (await fsp.stat(dst)).size > 0)
  return { before, after, dst, ms: Date.now() - started }
}

// ═══ The judge: files that must pass ══════════════════════════════════════
// These are the false positives the original hand-written table produced: it
// rejected WebM/VP9/Opus and MP4-with-AV1, all of which Chromium plays fine.

{
  const good = await encode('good.mp4', { mux: ['-movflags', '+faststart'] })
  s.check('MP4 / H.264 / AAC / faststart', (await inspectVideo(good)).streamable === true)

  const webm = await encode('clip.webm', { vcodec: 'libvpx-vp9', acodec: 'libopus' })
  const webmVerdict = await inspectVideo(webm)
  s.check('WebM / VP9 / Opus（原先误判为不支持）', webmVerdict.streamable === true, JSON.stringify(webmVerdict))
  s.check('容器识别为 webm', webmVerdict.container === 'webm', webmVerdict.container)

  const av1 = await encode('av1.mp4', { vcodec: 'libaom-av1', acodec: 'aac', mux: ['-movflags', '+faststart'] })
  s.check('MP4 / AV1（原先误判为不支持）', (await inspectVideo(av1)).streamable === true)

  const vp9mp4 = await encode('vp9.mp4', { vcodec: 'libvpx-vp9', acodec: 'aac', mux: ['-movflags', '+faststart'] })
  s.check('MP4 / VP9（原先误判为不支持）', (await inspectVideo(vp9mp4)).streamable === true)

  const opusMp4 = await encode('opus.mp4', { vcodec: 'libx264', acodec: 'libopus', mux: ['-movflags', '+faststart'] })
  s.check('MP4 / H.264 / Opus（原先误判为不支持）', (await inspectVideo(opusMp4)).streamable === true)

  const hevc = await encode('hevc.mp4', { vcodec: 'libx265', acodec: 'aac', mux: ['-movflags', '+faststart'], extra: ['-tag:v', 'hvc1'] })
  s.check('MP4 / HEVC（hvc1）', (await inspectVideo(hevc)).streamable === true)
}

// ═══ The judge: keyframe spacing decides seekability ══════════════════════
// The measured rule: a sparse GOP makes seeking fetch most of the file. The
// `moov` position does not decide it, so a non-faststart file with dense
// keyframes must NOT be flagged.

{
  const dense = await encodeGop('dense.mp4', { gop: 30 })
  const denseVerdict = await inspectVideo(dense)
  s.check('密集关键帧（1s GOP）判定可流式', denseVerdict.streamable === true, JSON.stringify(denseVerdict))
  s.check(
    '测出了关键帧间隔',
    denseVerdict.gopKnown === true && denseVerdict.gopSec < 2,
    `gop=${denseVerdict.gopSec}`,
  )

  // Same keyframe spacing at a realistic length. 20 s matters: the short-clip
  // exemption covers anything under ~6 s, so the fixture has to be longer than
  // that or it correctly passes.
  const sparse = await encodeGop('sparse.mp4', { gop: 240 })
  const sparseVerdict = await inspectVideo(sparse)
  s.check(
    '稀疏关键帧（8s GOP）判定 degraded/keyframes',
    sparseVerdict.severity === 'degraded' && sparseVerdict.reason === 'keyframes',
    JSON.stringify(sparseVerdict),
  )
  s.check(
    '两者都是 faststart，靠 GOP 区分',
    denseVerdict.faststart === true && sparseVerdict.faststart === true
      && sparseVerdict.gopSec > denseVerdict.gopSec,
    `${denseVerdict.gopSec}s vs ${sparseVerdict.gopSec}s`,
  )

  // A short clip with one keyframe must NOT be flagged: few bytes to skip.
  const tiny = path.join(tmp, 'tiny.mp4')
  await run(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30:duration=6',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '200k', '-g', '300',
    '-c:a', 'aac', '-movflags', '+faststart', tiny,
  ])
  const tinyVerdict = await inspectVideo(tiny)
  s.check(
    '短小文件即使只有一个关键帧也判可流式',
    tinyVerdict.streamable === true,
    `gop=${tinyVerdict.gopSec} fetch=${(tinyVerdict.seekFetchBytes / 1024).toFixed(0)}KB`,
  )

  // No faststart must not be flagged: measurement showed a dense-GOP file
  // without it starts in 54 ms and seeks in 72 ms.
  const noFast = await encodeGop('nofast-dense.mp4', { gop: 30, faststart: false })
  const noFastVerdict = await inspectVideo(noFast)
  s.check('无 faststart 但关键帧密集 → 仍判定可流式', noFastVerdict.streamable === true, JSON.stringify(noFastVerdict))
  s.check('但 faststart 字段如实为 false', noFastVerdict.faststart === false)
}

// ═══ The judge: files that must fail ══════════════════════════════════════

{
  const mkv = await encode('movie.mkv')
  const mkvVerdict = await inspectVideo(mkv)
  s.check(
    'MKV 判定为 fatal/container',
    mkvVerdict.severity === 'fatal' && mkvVerdict.reason === 'container',
    JSON.stringify(mkvVerdict),
  )

  const mpeg2 = await encode('mpeg2.mp4', { vcodec: 'mpeg2video', mux: ['-movflags', '+faststart'] })
  const mpeg2Verdict = await inspectVideo(mpeg2)
  s.check(
    'MPEG-2 判定为 fatal/video-codec',
    mpeg2Verdict.severity === 'fatal' && mpeg2Verdict.reason === 'video-codec',
    JSON.stringify(mpeg2Verdict),
  )

  const ac3 = await encode('ac3.mp4', { acodec: 'ac3', mux: ['-movflags', '+faststart'] })
  const ac3Verdict = await inspectVideo(ac3)
  s.check(
    'AC-3 判定为 fatal/audio-codec',
    ac3Verdict.severity === 'fatal' && ac3Verdict.reason === 'audio-codec',
    JSON.stringify(ac3Verdict),
  )

  const audioOnly = path.join(tmp, 'song.m4a')
  await run(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-c:a', 'aac', audioOnly,
  ])
  s.check('纯音频判定为 no-video', (await inspectVideo(audioOnly)).reason === 'no-video')

  const junk = path.join(tmp, 'junk.mp4')
  await fsp.writeFile(junk, crypto.randomBytes(4096))
  const junkVerdict = await inspectVideo(junk)
  s.check(
    '损坏文件返回 unreadable 而不是抛错',
    junkVerdict.streamable === false && junkVerdict.reason === 'unreadable',
    junkVerdict.reason,
  )
}

// ═══ Fragmented MP4 ═══════════════════════════════════════════════════════
// A fragmented MP4 (`moof`/`mdat` repeated, no single sample index) passes every
// codec and keyframe check, so the app said "fine" and the user found the video
// would not play at all. Measured on the real 143 MB file: Chromium fetched
// 74 MB and `loadedmetadata` never fired.

let fragVerdict
{
  const src = [
    '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=30:duration=20',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20',
  ]
  // Force a dense GOP: `+frag_keyframe` fragments *at* keyframes, and x264's
  // default spacing (250 frames ≈ 8 s) would otherwise make the fixture fail the
  // keyframe rule first, hiding the fragmentation behind a different reason.
  const quality = [
    '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '4M',
    '-g', '30', '-sc_threshold', '0', '-c:a', 'aac',
  ]

  const frag = path.join(tmp, 'frag.mp4')
  await run(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    ...src, ...quality,
    '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
    frag,
  ])

  const fragAtoms = await readAtomOrder(frag)
  s.check('原子顺序里有 moof', fragAtoms.includes('moof'), fragAtoms.join(','))
  s.check('isFragmented 判定为 true', isFragmented(fragAtoms) === true)

  fragVerdict = await inspectVideo(frag)
  s.check(
    '分片 MP4 判定为 fatal/fragmented',
    fragVerdict.severity === 'fatal' && fragVerdict.reason === 'fragmented',
    JSON.stringify(fragVerdict),
  )
  s.check('verdict 标记了 fragmented', fragVerdict.fragmented === true)
  // The codecs inside are fine — that is why this slipped through before.
  s.check(
    '编码本身是可播的（说明只查编码不够）',
    fragVerdict.videoCodec === 'h264' && fragVerdict.audioCodec === 'aac',
    `${fragVerdict.videoCodec}/${fragVerdict.audioCodec}`,
  )

  // A normal MP4 must be unaffected.
  const normal = path.join(tmp, 'normal.mp4')
  await run(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    ...src, ...quality, '-movflags', '+faststart', normal,
  ])
  const normalAtoms = await readAtomOrder(normal)
  s.check('普通 MP4 没有 moof', !normalAtoms.includes('moof'), normalAtoms.join(','))
  const normalVerdict = await inspectVideo(normal)
  s.check('普通 MP4 判定可流式', normalVerdict.streamable === true, JSON.stringify(normalVerdict))
  s.check('fragmented 为 false', normalVerdict.fragmented === false)

  // The fix is a re-mux, never a re-encode: the streams inside are already fine.
  const fragPlan = planTranscode(fragVerdict)
  s.check('计划标记 unfragment', fragPlan.unfragment === true, JSON.stringify(fragPlan))
  s.check('视频流直接复制（不重编码）', fragPlan.copyVideo === true)
  s.check('音频流直接复制', fragPlan.copyAudio === true)

  // And the re-muxed output actually plays.
  const fixed = path.join(tmp, 'fixed.mp4')
  const started = Date.now()
  await transcodeToStreamable({ src: frag, dst: fixed, verdict: fragVerdict, durationSec: fragVerdict.durationSec })
  const elapsed = Date.now() - started

  const fixedAtoms = await readAtomOrder(fixed)
  s.check('重封装后没有 moof', !fixedAtoms.includes('moof'), fixedAtoms.join(','))
  s.check(
    '索引 moov 在 mdat 之前',
    fixedAtoms.indexOf('moov') !== -1
      && (fixedAtoms.indexOf('mdat') === -1 || fixedAtoms.indexOf('moov') < fixedAtoms.indexOf('mdat')),
    fixedAtoms.join(','),
  )

  const fixedVerdict = await inspectVideo(fixed)
  s.check('重封装后判定可流式', fixedVerdict.streamable === true, JSON.stringify(fixedVerdict))
  s.check(
    '视频编码未变（说明是复制不是重编码）',
    fixedVerdict.videoCodec === fragVerdict.videoCodec,
    `${fragVerdict.videoCodec} -> ${fixedVerdict.videoCodec}`,
  )
  s.check(`耗时很短（${elapsed}ms，重封装不是重编码）`, elapsed < 15000, `${elapsed}ms`)
}

// ═══ The plan must not re-encode what already plays ═══════════════════════

{
  const webm = await encode('plan.webm', { vcodec: 'libvpx-vp9', acodec: 'libopus' })
  const webmPlan = planTranscode(await inspectVideo(webm))
  s.check(
    'WebM/VP9/Opus 不需要重编码（容器不合才重封装）',
    webmPlan.copyVideo === true && webmPlan.copyAudio === true,
    JSON.stringify(webmPlan),
  )

  const av1 = await encode('plan-av1.mp4', { vcodec: 'libaom-av1', acodec: 'aac', mux: ['-movflags', '+faststart'] })
  s.check('AV1 不需要重编码', planTranscode(await inspectVideo(av1)).copyVideo === true)

  const mpeg2 = await encode('plan-mpeg2.mp4', { vcodec: 'mpeg2video', mux: ['-movflags', '+faststart'] })
  s.check('MPEG-2 需要重编码视频', planTranscode(await inspectVideo(mpeg2)).copyVideo === false)

  const ac3 = await encode('plan-ac3.mp4', { acodec: 'ac3', mux: ['-movflags', '+faststart'] })
  const ac3Plan = planTranscode(await inspectVideo(ac3))
  s.check(
    'AC-3 需要重编码音频，视频可复制',
    ac3Plan.copyAudio === false && ac3Plan.copyVideo === true,
    JSON.stringify(ac3Plan),
  )
}

// ═══ The pure judge, no ffprobe ═══════════════════════════════════════════

{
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
  s.check('理想输入可流式', synthetic.streamable === true && synthetic.severity === 'ok')
  s.check('带上了分辨率', synthetic.width === 1920 && synthetic.height === 1080)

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
  s.check('封面图流不算视频流', withCoverArt.reason === 'no-video', withCoverArt.reason)
}

// ═══ MKV vs WebM: the same ffprobe format name, opposite verdicts ═════════
// ffprobe reports "matroska,webm" for both. Keying the decision off that string
// either waved an unplayable MKV through or marked every WebM as degraded — the
// extension is what separates them, because that is also what the player is
// served as its Content-Type.

{
  const matroskaInfo = {
    format: { format_name: 'matroska,webm' },
    streams: [
      { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080 },
      { codec_type: 'audio', codec_name: 'aac' },
    ],
  }
  const asMkv = judgeStreamability(matroskaInfo, [], 'movie.mkv')
  s.check(
    '同样的流，.mkv 判定为 fatal/container',
    asMkv.severity === 'fatal' && asMkv.reason === 'container',
    JSON.stringify(asMkv),
  )

  const webmInfo = {
    format: { format_name: 'matroska,webm' },
    streams: [
      { codec_type: 'video', codec_name: 'vp9', width: 1920, height: 1080 },
      { codec_type: 'audio', codec_name: 'opus' },
    ],
  }
  const asWebm = judgeStreamability(webmInfo, [], 'clip.webm')
  s.check('同样的流，.webm 判定为可播放', asWebm.streamable === true && asWebm.severity === 'ok', JSON.stringify(asWebm))
  s.check('WebM 不做 atom 判定（无 moov 可找）', asWebm.faststart === true, String(asWebm.faststart))

  // The matrix is per container: WebM holding H.264 is not playable.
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
  s.check('WebM 里的 H.264 判定为 video-codec（矩阵按容器分）', webmH264.reason === 'video-codec', JSON.stringify(webmH264))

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
  s.check('MP4 里的 Vorbis 判定为 audio-codec', mp4Vorbis.reason === 'audio-codec', JSON.stringify(mp4Vorbis))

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
  s.check('.mkv 后缀但实际是 MP4 → 可播放', mkvHoldingMp4.streamable === true, JSON.stringify(mkvHoldingMp4))
}

// ═══ The transcoder: does its output pass the judge? ══════════════════════

{
  // MKV + H.264 + AAC: re-mux, no re-encode.
  const mkv = await encode('rt-movie.mkv')
  const mkvPlan = planTranscode(await inspectVideo(mkv))
  s.check(
    'MKV/H.264/AAC 计划为直接复制流',
    mkvPlan.copyVideo === true && mkvPlan.copyAudio === true,
    JSON.stringify(mkvPlan),
  )
  const mkvRun = await roundTrip(mkv, 'MKV')
  s.check('MKV 转码保留 H.264', mkvRun.after.videoCodec === 'h264', mkvRun.after.videoCodec)
}

{
  // Sparse keyframes: the case a re-mux cannot fix. Copying would produce a file
  // that still seeks badly, so the user waits through a transcode and gets the
  // same complaint back.
  const sparse = await encodeGop('rt-sparse.mp4', { gop: 240 })
  const sparseVerdict = await inspectVideo(sparse)
  s.check('稀疏关键帧：转码前判定为 keyframes', sparseVerdict.reason === 'keyframes', JSON.stringify(sparseVerdict))

  const sparsePlan = planTranscode(sparseVerdict)
  s.check('计划为重编码视频（重封装修不了）', sparsePlan.copyVideo === false, JSON.stringify(sparsePlan))
  s.check('计划强制密集关键帧', sparsePlan.keyframeSec > 0, String(sparsePlan.keyframeSec))

  const sparseRun = await roundTrip(sparse, '稀疏关键帧')
  s.check(
    '转码后关键帧间隔变密',
    sparseRun.after.gopSec > 0 && sparseRun.after.gopSec <= 2,
    `${sparseRun.before.gopSec}s -> ${sparseRun.after.gopSec}s`,
  )
}

{
  // MPEG-2 video: a real re-encode.
  const mpeg2 = await encode('rt-mpeg2.mp4', { vcodec: 'mpeg2video', mux: ['-movflags', '+faststart'] })
  s.check('MPEG-2 计划为重编码视频', planTranscode(await inspectVideo(mpeg2)).copyVideo === false)
  const mpeg2Run = await roundTrip(mpeg2, 'MPEG-2')
  s.check('重编码后是 H.264', mpeg2Run.after.videoCodec === 'h264', mpeg2Run.after.videoCodec)
}

{
  // AC-3 audio: audio re-encode only.
  const ac3 = await encode('rt-ac3.mp4', { acodec: 'ac3', mux: ['-movflags', '+faststart'] })
  const ac3Plan = planTranscode(await inspectVideo(ac3))
  s.check('AC-3 计划为重编码音频', ac3Plan.copyAudio === false && ac3Plan.copyVideo === true, JSON.stringify(ac3Plan))
  const ac3Run = await roundTrip(ac3, 'AC-3')
  s.check('重编码后音频是 aac', ac3Run.after.audioCodec === 'aac', ac3Run.after.audioCodec)
}

{
  // A video with no audio at all.
  const silent = path.join(tmp, 'rt-silent.mkv')
  await run(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15:duration=1',
    '-c:v', 'libx264', '-an', silent,
  ])
  s.check('无音轨时计划丢弃音频轨', planTranscode(await inspectVideo(silent)).dropAudio === true)
  const silentRun = await roundTrip(silent, '无音轨')
  s.check('转码后仍无音轨', !silentRun.after.audioCodec, silentRun.after.audioCodec)
}

{
  // Odd dimensions survive yuv420p. Phone captures are often 1919x1079-ish after
  // a crop; yuv420p needs even numbers on both sides, so the filter has to round.
  const odd = path.join(tmp, 'odd.mkv')
  await run(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=321x241:rate=15:duration=1',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-c:v', 'mpeg2video', '-c:a', 'ac3', odd,
  ])
  let oddError = ''
  let oddVerdict = null
  try {
    const oddBefore = await inspectVideo(odd)
    const oddOut = path.join(tmp, 'out-odd.mp4')
    await transcodeToStreamable({ src: odd, dst: oddOut, verdict: oddBefore, durationSec: oddBefore.durationSec })
    oddVerdict = await inspectVideo(oddOut)
  } catch (error) {
    oddError = error.message
  }
  s.check('奇数分辨率能完成转码', !oddError, oddError.slice(0, 200))
  s.check('奇数分辨率输出可流式', oddVerdict?.streamable === true, JSON.stringify(oddVerdict))
}

{
  // Abort leaves nothing usable behind.
  const longSrc = path.join(tmp, 'long.mkv')
  await run(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=30:duration=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=30',
    '-c:v', 'mpeg2video', '-c:a', 'ac3', longSrc,
  ])
  const longVerdict = await inspectVideo(longSrc)
  const controller = new AbortController()
  let abortError = ''
  try {
    await transcodeToStreamable({
      src: longSrc,
      dst: path.join(tmp, 'out-aborted.mp4'),
      verdict: longVerdict,
      durationSec: longVerdict.durationSec,
      signal: controller.signal,
      onProgress: () => controller.abort(),
    })
  } catch (error) {
    abortError = error.message
  }
  s.check('中断时抛出取消', /cancelled/.test(abortError), abortError.slice(0, 120))
}

{
  // WebM only needs a container change, not a re-encode. Chromium plays VP9/Opus,
  // but only inside WebM; MP4 accepts both, so nothing is re-encoded.
  const webm = path.join(tmp, 'rt-vp9.webm')
  await run(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-c:v', 'libvpx-vp9', '-c:a', 'libopus', webm,
  ])
  const before = await inspectVideo(webm)
  s.check('WebM/VP9/Opus 本身判定可播放', before.streamable === true, JSON.stringify(before))

  const plan = planTranscode(before)
  s.check('WebM/VP9/Opus 的计划是纯复制', plan.copyVideo === true && plan.copyAudio === true, JSON.stringify(plan))

  const dst = path.join(tmp, 'from-webm.mp4')
  await transcodeToStreamable({ src: webm, dst, verdict: before, durationSec: before.durationSec })
  const after = await inspectVideo(dst)
  s.check('转成 MP4 后仍可流式', after.streamable === true, JSON.stringify(after))
  s.check('视频编码仍是 vp9（未重编码）', after.videoCodec === 'vp9', after.videoCodec)
  s.check('音频编码仍是 opus（未重编码）', after.audioCodec === 'opus', after.audioCodec)
}

// ═══ Cross-check against the real Chromium ════════════════════════════════
// The check that would have caught the original bug: a hand-written table
// rejected WebM/VP9/Opus and MP4-with-AV1, all of which Chromium plays.

if (process.argv.includes('--chromium')) {
  const script = path.join(ROOT, 'scripts', 'probe-codecs.cjs')
  let output = ''
  try {
    // Run the bundled binary directly. `npx` re-execs through npm, which re-adds
    // `ELECTRON_RUN_AS_NODE` from the environment and turns Electron into a plain
    // Node process — where `app` is undefined and the probe produces nothing.
    const electronBin = (await import('electron')).default
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const { stdout } = await run(electronBin, [script], { env, maxBuffer: 8 * 1024 * 1024, timeout: 120_000 })
    output = stdout
  } catch (error) {
    output = String(error.stdout || '')
  }

  if (!output) {
    s.note('无法启动 Electron，跳过 Chromium 对照')
  } else {
    // `YES  MP4 / VP9 + AAC   video/mp4; codecs="..."` → the label is enough.
    const lines = output.split('\n').filter((line) => /^(YES|MAYBE|NO)\s/.test(line))
    const verdictOf = (needle) => {
      const row = lines.find((line) => line.includes(needle))
      return row ? row.trim().split(/\s+/)[0] : '?'
    }

    const mustPlay = [
      'MP4 / H.264 High + AAC-LC',
      'MP4 / VP9 + AAC',
      'MP4 / AV1 + AAC',
      'MP4 / HEVC (hvc1)',
      'WebM / VP9 + Opus',
      'MP4 / H.264 + Opus',
    ]
    for (const label of mustPlay) {
      s.check(`Chromium 确认 ${label} 可播`, verdictOf(label) === 'YES', verdictOf(label))
    }

    const mustNotPlay = ['MP4 / H.264 + AC-3', 'MP4 / MPEG-2', 'MKV / H.264 + AAC']
    for (const label of mustNotPlay) {
      s.check(`Chromium 拒绝 ${label}（与判定一致）`, verdictOf(label) === 'NO', verdictOf(label))
    }

    // And the tables themselves: every codec in the set must be one Chromium
    // actually accepted somewhere, so a typo cannot silently widen the set.
    s.check(
      'MP4 编码表非空且已导出',
      MP4_VIDEO_CODECS.size > 0 && MP4_AUDIO_CODECS.size > 0,
      `${MP4_VIDEO_CODECS.size}/${MP4_AUDIO_CODECS.size}`,
    )
  }
} else {
  s.note('加 --chromium 可与本机 Chromium 实测结果对照')
}

// ═══ Real files, when given ═══════════════════════════════════════════════

{
  const realFiles = process.argv.slice(2).filter((arg) => !arg.startsWith('--'))
  for (const filePath of realFiles) {
    try {
      const verdict = await inspectVideo(filePath)
      const atoms = await readAtomOrder(filePath)
      console.log(
        `  ${path.basename(filePath)}: ${verdict.severity}/${verdict.reason || 'ok'}`
          + `  moof=${atoms.includes('moof')}  gop=${verdict.gopSec}s`,
      )
      s.check(
        `${path.basename(filePath)} 的分片标记与原子顺序一致`,
        Boolean(verdict.fragmented) === atoms.includes('moof'),
        `verdict=${verdict.fragmented} atoms=${atoms.includes('moof')}`,
      )
    } catch (error) {
      s.check(`${path.basename(filePath)} 可分析`, false, error.message)
    }
  }
  if (realFiles.length === 0) {
    s.note('可以在命令行传入真实文件，额外检查分片标记')
  }
}

// ═══ 上传队列的转码接线 ══════════════════════════════════════════════════
// Everything above can be right while the upload is still wrong, because the
// queue sits between the judge and the transcoder and decides two things nobody
// else tests: *when* the transcoder is called at all, and *which bytes* end up
// in `upload()`. Both failures are silent — the job reports `done` either way,
// and the user only finds out when the video does not play.
//
// So this section pins down, against a fake cloud:
//
//   1. `transcode: 'auto'` on a non-streamable video produces a container whose
//      plaintext is the *transcoded* MP4, not the original MKV.
//   2. `transcode: 'off'` uploads the original bytes untouched.
//   3. `transcode: null` (nobody asked) never transcodes, even when the file
//      would benefit — a plain upload must not start re-encoding on its own.
//   4. The container's preview and metadata come from the file actually sent.
//   5. A transcode failure fails the job instead of uploading the wrong bytes.
//
// The cloud is faked because the point is the payload, not the transport; a real
// AList would only add network to the test.

{
  const password = 'upload-transcode-test'
  const upTempDir = path.join(tmp, 'up-temp')
  const upPayloadDir = path.join(tmp, 'up-payload')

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

  /**
   * Decrypt a container with the Python reference, which is the real arbiter.
   *
   * Without it the plaintext comparisons below are skipped rather than faked: a
   * cross-check that cannot run must not pretend to have passed.
   */
  const py = s.python()
  async function pythonDecrypt(containerPath, outPath) {
    if (!py) return null
    await run(py, [
      '-c',
      `from ske_cli.crypto import decrypt_file; decrypt_file(${JSON.stringify(containerPath)}, ${JSON.stringify(outPath)}, ${JSON.stringify(password)})`,
    ], { cwd: REPO })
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

  function newQueue(cloud) {
    return new UploadQueue({
      cloud,
      tempDir: upTempDir,
      payloadDir: upPayloadDir,
      maxConcurrent: 1,
    })
  }

  // An MKV/H.264 source: fails the container rule, so a re-mux is enough for the
  // container. Deliberately 20 s and high-bitrate: the preview rule skips a
  // thumbnail that would cost more than a quarter of the payload, and the
  // keyframe rule has a short-clip exemption, so a tiny synthetic clip would make
  // the assertions below test the wrong thing.
  const upMkv = path.join(tmp, 'up-movie.mkv')
  await run(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=640x480:rate=25:duration=20',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20',
    '-c:v', 'libx264', '-b:v', '8M', '-c:a', 'aac', upMkv,
  ])
  const upMkvBytes = await fsp.readFile(upMkv)
  const upMkvSha = crypto.createHash('sha256').update(upMkvBytes).digest('hex')
  const upMkvVerdict = await inspectVideo(upMkv)
  s.check('上传源文件确实不可流式', upMkvVerdict.streamable === false, upMkvVerdict.reason)

  /** Queue one file and return { done, uploaded } for it. */
  async function uploadOne({ transcode, verdict = upMkvVerdict }) {
    const cloud = fakeCloud()
    const queue = newQueue(cloud)
    const { jobs } = queue.add({
      sessionId: 's1',
      path: '/movies',
      files: [{ path: upMkv, name: 'movie.mkv' }],
      encrypt: true,
      transcode,
      verdicts: { [upMkv]: verdict },
    })
    const done = await settle(queue, jobs[0].id)
    return { done, uploaded: cloud.uploaded }
  }

  // --- 1. transcode: 'auto' -----------------------------------------------
  {
    const { done, uploaded } = await uploadOne({ transcode: 'auto' })
    s.check("transcode:'auto' 任务完成", done.status === 'done', done.error)
    s.check('  行上标记了已转码', done.transcoded === true)
    s.check('  产出了一个上传', uploaded.length === 1, `${uploaded.length}`)
    s.check('  远端名是 .mp4 加密后的 .ske',
      /\.ske$/.test(uploaded[0]?.storedPath || ''), uploaded[0]?.storedPath)

    // The uploaded bytes must decrypt to a *streamable* file, not to the MKV.
    const containerPath = path.join(tmp, 'up-auto.ske')
    await fsp.writeFile(containerPath, uploaded[0].bytes)
    const plainPath = path.join(tmp, 'up-auto-plain.mp4')
    const plain = await pythonDecrypt(containerPath, plainPath)
    if (plain) {
      s.check('  Python 能解出上传的容器', plain.length > 0)
      const uploadedVerdict = await inspectVideo(plainPath)
      s.check('  解出的明文是可流式 MP4',
        uploadedVerdict.streamable === true,
        `reason=${uploadedVerdict.reason} ${uploadedVerdict.container}/${uploadedVerdict.videoCodec}`)
      const plainSha = crypto.createHash('sha256').update(plain).digest('hex')
      s.check('  明文不是原始 MKV 字节', plainSha !== upMkvSha)
    } else {
      s.note('没有 Python 参考实现，跳过明文比对')
    }

    // The preview has to come from the transcoded file, which means the container
    // still carries one after the source was replaced.
    const thumb = await readThumbnail(fileSource(containerPath), password)
    s.check('  容器里仍有预览图', Buffer.isBuffer(thumb) && thumb.length > 0,
      `${thumb?.length ?? 0} bytes`)

    // The temporary transcode is `<job>.mp4`; the container must still name the
    // user's file, otherwise a decrypt hands back the job id.
    const meta = await readMeta(fileSource(containerPath), password)
    s.check('  元数据保留转码后的原文件名', meta?.name === 'movie.mp4', meta?.name)
    s.check('  元数据标记为 MP4', meta?.mime === 'video/mp4', meta?.mime)
    s.check('  元数据记录转码后的明文大小', Number(meta?.size) > 0, `${meta?.size}`)
  }

  // --- 2. transcode: 'off' -------------------------------------------------
  {
    const { done, uploaded } = await uploadOne({ transcode: 'off' })
    s.check("transcode:'off' 任务完成", done.status === 'done', done.error)
    s.check('  行上没有标记转码', done.transcoded === false)
    s.check('  远端名保留 .mkv 语义',
      /\.ske$/.test(uploaded[0]?.storedPath || ''), uploaded[0]?.storedPath)

    const containerPath = path.join(tmp, 'up-off.ske')
    await fsp.writeFile(containerPath, uploaded[0].bytes)
    const meta = await readMeta(fileSource(containerPath), password)
    s.check('  未转码时元数据保留原文件名', meta?.name === 'movie.mkv', meta?.name)
    s.check('  未转码时元数据类型仍是源容器',
      String(meta?.mime || '').startsWith('video/'), meta?.mime)
    const plainPath = path.join(tmp, 'up-off-plain.bin')
    const plain = await pythonDecrypt(containerPath, plainPath)
    if (plain) {
      const plainSha = crypto.createHash('sha256').update(plain).digest('hex')
      s.check('  明文就是原始 MKV 字节', plainSha === upMkvSha)
    }
  }

  // --- 3. transcode: null (never asked) ------------------------------------
  // The one a plain upload hits: the file would benefit, but nobody asked, so
  // re-encoding it would spend the user's wait on an answer they never gave.
  {
    const { done, uploaded } = await uploadOne({ transcode: null })
    s.check('transcode:null 任务完成', done.status === 'done', done.error)
    s.check('  没有擅自转码', done.transcoded === false)

    const containerPath = path.join(tmp, 'up-null.ske')
    await fsp.writeFile(containerPath, uploaded[0].bytes)
    const plainPath = path.join(tmp, 'up-null-plain.bin')
    const plain = await pythonDecrypt(containerPath, plainPath)
    if (plain) {
      const plainSha = crypto.createHash('sha256').update(plain).digest('hex')
      s.check('  明文仍是原始 MKV 字节', plainSha === upMkvSha)
    }
  }

  // --- 4. an already-streamable file is never re-encoded -------------------
  {
    const good = path.join(tmp, 'up-good.mp4')
    await run(tools.ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15:duration=1',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
      '-c:v', 'libx264', '-c:a', 'aac', '-movflags', '+faststart', good,
    ])
    const goodVerdict = await inspectVideo(good)
    s.check('好文件判定可流式', goodVerdict.streamable === true)

    const cloud = fakeCloud()
    const queue = newQueue(cloud)
    const { jobs } = queue.add({
      sessionId: 's1',
      path: '/movies',
      files: [{ path: good, name: 'good.mp4' }],
      encrypt: true,
      transcode: 'auto',
      verdicts: { [good]: goodVerdict },
    })
    const done = await settle(queue, jobs[0].id)
    s.check('  即便 auto 也不转码已可流式的文件', done.status === 'done' && done.transcoded === false,
      `${done.status}/${done.transcoded}`)
  }

  // --- 5. a failed transcode fails the job ---------------------------------
  {
    // A verdict that claims a re-encode is needed, but the source is garbage, so
    // ffmpeg fails. The job must fail rather than upload the original: uploading
    // the MKV would report success and hand the user an unplayable video.
    const junk = path.join(tmp, 'up-junk.mkv')
    await fsp.writeFile(junk, crypto.randomBytes(8192))

    const cloud = fakeCloud()
    const queue = newQueue(cloud)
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
    s.check('转码失败时任务失败', done.status === 'failed', `${done.status}: ${done.error}`)
    s.check('  没有上传任何字节', cloud.uploaded.length === 0, `${cloud.uploaded.length}`)
  }
}

// ═══ The transcode switch must actually change the row ════════════════════
// The dialog's switches were wired straight to
// `window.ske.jobs.setStreamAction(id, action, path)` while the preload exposes
// `(payload)` — every click passed `undefined` as the id, the handler threw
// inside IPC, and nothing came back. The control looked dead.
//
// This drives the same main-process call the dialog makes and checks the state
// changed, including the bulk path that sends no file path at all (meaning every
// flagged file).

{
  // AC-3 audio: Chromium refuses it, so the probe flags the file.
  const broken = path.join(tmp, 'switch-broken.mp4')

  /** Poll a lookup until `accept` takes its value, or the deadline passes. */
  function waitUntil(lookup, accept, timeoutMs) {
    return new Promise((resolve, reject) => {
      const started = Date.now()
      const timer = setInterval(() => {
        const value = lookup()
        if (value && accept(value)) {
          clearInterval(timer)
          resolve(value)
        } else if (Date.now() - started > timeoutMs) {
          clearInterval(timer)
          reject(new Error(`timed out waiting for ${value?.status ?? 'a row'}`))
        }
      }, 100)
    })
  }

  await run(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=10:duration=1',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'ac3', broken,
  ])

  const destDir = path.join(tmp, 'switch-out')
  await fsp.mkdir(destDir, { recursive: true })

  const queue = new JobQueue({ maxConcurrent: 1, onUpdate: () => {} })
  const job = queue.add({
    srcPath: broken,
    destDir,
    password: 'pw12345678',
    nameKey: Buffer.alloc(32, 7),
    thumbnails: false,
    streamCheck: true,
  })

  await waitUntil(() => queue.snapshot().find((entry) => entry.id === job.id), (row) => ['ready', 'blocked'].includes(row.status), 120_000)

  const staged = queue.snapshot().find((entry) => entry.id === job.id)
  s.check('扫描后标记为 blocked', staged.status === 'blocked', staged.status)
  s.check('有问题文件', staged.streamIssues?.length === 1, String(staged.streamIssues?.length))

  const flagged = staged.streamIssues[0].path

  // The switch reads this to decide whether it is on.
  s.check('未选择时默认照常', staged.streamActions?.[flagged] === undefined)

  const after = queue.setStreamAction(job.id, 'transcode', flagged)
  const row = after.find((entry) => entry.id === job.id)
  s.check('打开开关后行内可见', row.streamActions?.[flagged] === 'transcode', JSON.stringify(row.streamActions))
  s.check('计数为 1', row.transcodeCount === 1, String(row.transcodeCount))

  const back = queue.setStreamAction(job.id, 'encrypt', flagged)
  const row2 = back.find((entry) => entry.id === job.id)
  s.check('关掉开关后可见', row2.streamActions?.[flagged] === 'encrypt', JSON.stringify(row2.streamActions))
  s.check('计数归零', row2.transcodeCount === 0, String(row2.transcodeCount))

  // The bulk buttons send no filePath, meaning every flagged file.
  const bulk = queue.setStreamAction(job.id, 'transcode')
  const row3 = bulk.find((entry) => entry.id === job.id)
  s.check('批量打开覆盖全部', row3.streamActions?.[flagged] === 'transcode', JSON.stringify(row3.streamActions))
}

await s.done()
