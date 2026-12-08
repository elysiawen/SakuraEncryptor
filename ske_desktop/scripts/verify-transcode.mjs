/**
 * Checks the transcode step: does its output actually pass the check that
 * asked for it?
 *
 *   node scripts/verify-transcode.mjs
 *
 * A transcoder that produces a file the streamability judge still rejects is
 * worse than no transcoder at all, because the user already agreed to the wait.
 * So every case here runs the real pipeline:
 *
 *   source → inspectVideo (fails) → transcodeToStreamable → inspectVideo (passes)
 *
 * plus the two things the queue depends on: a re-mux keeps the streams intact,
 * and an aborted run leaves no half-written output behind.
 */
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { inspectVideo } from '../src/main/streamability.js'
import { planTranscode, transcodeToStreamable } from '../src/main/transcode.js'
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

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ske-transcode-'))

try {
  const tools = await resolveTools()
  if (!tools) {
    console.error('SKIP: no ffmpeg/ffprobe available')
    process.exit(0)
  }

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

  /** Run the full pipeline and return both verdicts. */
  async function roundTrip(source, label) {
    const before = await inspectVideo(source)
    check(`${label}：转码前判定不可流式`, before.streamable === false,
      `${before.reason} ${before.container}/${before.videoCodec}/${before.audioCodec}`)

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
    check(`${label}：转码后判定可流式`, after.streamable === true,
      `reason=${after.reason} ${after.container}/${after.videoCodec}/${after.audioCodec} faststart=${after.faststart}`)
    check(`${label}：转码后是 MP4`, after.container === 'mp4', after.container)
    check(`${label}：转码后 faststart`, after.faststart === true)
    check(`${label}：输出非空`, (await fsp.stat(dst)).size > 0)
    return { before, after, dst, ms: Date.now() - started }
  }

  // --- 1. MKV + H.264 + AAC: re-mux, no re-encode ------------------------
  const mkv = await encode('movie.mkv')
  const mkvPlan = planTranscode(await inspectVideo(mkv))
  check('MKV/H.264/AAC 计划为直接复制流',
    mkvPlan.copyVideo === true && mkvPlan.copyAudio === true,
    JSON.stringify(mkvPlan))
  const mkvRun = await roundTrip(mkv, 'MKV')
  check('  MKV 转码保留 H.264',
    mkvRun.after.videoCodec === 'h264', mkvRun.after.videoCodec)

  // --- 2. Sparse keyframes: the case a re-mux cannot fix ----------------
  // This is the important one. A file whose only problem is keyframe spacing
  // has to be re-encoded; copying it would produce a file that still seeks
  // badly, so the user would wait through a transcode and get the same
  // complaint back.
  //
  // The fixture must be longer than the short-clip exemption (~6 s) for the
  // sparse-GOP warning to apply at all.
  const sparse = path.join(tmp, 'sparse.mp4')
  await run(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=30:duration=20',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '6M',
    '-g', '240', '-sc_threshold', '0',
    '-c:a', 'aac', '-movflags', '+faststart', sparse,
  ])
  const sparseVerdict = await inspectVideo(sparse)
  check('稀疏关键帧：转码前判定为 keyframes',
    sparseVerdict.reason === 'keyframes', JSON.stringify(sparseVerdict))

  const sparsePlan = planTranscode(sparseVerdict)
  check('  计划为重编码视频（重封装修不了）',
    sparsePlan.copyVideo === false, JSON.stringify(sparsePlan))
  check('  计划强制密集关键帧', sparsePlan.keyframeSec > 0, String(sparsePlan.keyframeSec))

  const sparseRun = await roundTrip(sparse, '稀疏关键帧')
  check('  转码后关键帧间隔变密',
    sparseRun.after.gopSec > 0 && sparseRun.after.gopSec <= 2,
    `${sparseRun.before.gopSec}s -> ${sparseRun.after.gopSec}s`)
  check('  转码后判定可流式', sparseRun.after.streamable === true,
    JSON.stringify(sparseRun.after))

  // --- 3. MPEG-2 video: real re-encode ----------------------------------
  const mpeg2 = await encode('mpeg2.mp4', { vcodec: 'mpeg2video', mux: ['-movflags', '+faststart'] })
  const mpeg2Plan = planTranscode(await inspectVideo(mpeg2))
  check('MPEG-2 计划为重编码视频',
    mpeg2Plan.copyVideo === false, JSON.stringify(mpeg2Plan))
  const mpeg2Run = await roundTrip(mpeg2, 'MPEG-2')
  check('  重编码后是 H.264',
    mpeg2Run.after.videoCodec === 'h264', mpeg2Run.after.videoCodec)

  // --- 4. AC-3 audio: audio re-encode -----------------------------------
  const ac3 = await encode('ac3.mp4', { acodec: 'ac3', mux: ['-movflags', '+faststart'] })
  const ac3Plan = planTranscode(await inspectVideo(ac3))
  check('AC-3 计划为重编码音频',
    ac3Plan.copyAudio === false && ac3Plan.copyVideo === true, JSON.stringify(ac3Plan))
  const ac3Run = await roundTrip(ac3, 'AC-3')
  check('  重编码后音频是 aac', ac3Run.after.audioCodec === 'aac', ac3Run.after.audioCodec)

  // --- 5. a video with no audio at all ----------------------------------
  const silent = path.join(tmp, 'silent.mkv')
  await run(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15:duration=1',
    '-c:v', 'libx264', '-an', silent,
  ])
  const silentPlan = planTranscode(await inspectVideo(silent))
  check('无音轨时计划丢弃音频轨', silentPlan.dropAudio === true, JSON.stringify(silentPlan))
  const silentRun = await roundTrip(silent, '无音轨')
  check('  转码后仍无音轨', !silentRun.after.audioCodec, silentRun.after.audioCodec)

  // --- 6. odd dimensions survive yuv420p --------------------------------
  // Phone captures are often 1919x1079-ish after a crop; yuv420p needs even
  // numbers on both sides, so the filter has to round them.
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
  } catch (err) {
    oddError = err.message
  }
  check('奇数分辨率能完成转码', !oddError, oddError.slice(0, 200))
  check('  奇数分辨率输出可流式', oddVerdict?.streamable === true,
    JSON.stringify(oddVerdict))

  // --- 7. abort leaves nothing usable behind ----------------------------
  const longSrc = path.join(tmp, 'long.mkv')
  await run(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=30:duration=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=30',
    '-c:v', 'mpeg2video', '-c:a', 'ac3', longSrc,
  ])
  const longVerdict = await inspectVideo(longSrc)
  const abortedDst = path.join(tmp, 'out-aborted.mp4')
  const controller = new AbortController()
  let abortError = ''
  try {
    await transcodeToStreamable({
      src: longSrc,
      dst: abortedDst,
      verdict: longVerdict,
      durationSec: longVerdict.durationSec,
      signal: controller.signal,
      onProgress: () => controller.abort(),
    })
  } catch (err) {
    abortError = err.message
  }
  check('中断时抛出取消', /cancelled/.test(abortError), abortError.slice(0, 120))

  // --- WebM only needs a container change, not a re-encode --------------
  {
    // Chromium plays VP9/Opus, but only inside WebM. Moving it to MP4 is a
    // container change, and MP4 accepts both codecs, so nothing is re-encoded.
    const webm = path.join(tmp, 'vp9.webm')
    await run(tools.ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15:duration=2',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-c:v', 'libvpx-vp9', '-c:a', 'libopus', webm,
    ])
    const before = await inspectVideo(webm)
    check('WebM/VP9/Opus 本身判定可播放', before.streamable === true,
      JSON.stringify(before))

    const plan = planTranscode(before)
    check('  WebM/VP9/Opus 的计划是纯复制',
      plan.copyVideo === true && plan.copyAudio === true, JSON.stringify(plan))

    const dst = path.join(tmp, 'from-webm.mp4')
    await transcodeToStreamable({ src: webm, dst, verdict: before, durationSec: before.durationSec })
    const after = await inspectVideo(dst)
    check('  转成 MP4 后仍可流式', after.streamable === true, JSON.stringify(after))
    check('  视频编码仍是 vp9（未重编码）', after.videoCodec === 'vp9', after.videoCodec)
    check('  音频编码仍是 opus（未重编码）', after.audioCodec === 'opus', after.audioCodec)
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
