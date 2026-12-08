/**
 * Regression test for fragmented MP4, using real files when they are present.
 *
 *   node scripts/verify-fragmented.mjs [file ...]
 *
 * The bug this covers: a fragmented MP4 (`moof`/`mdat` repeated, no single
 * sample index) passes every codec and keyframe check, so the app said "fine"
 * and the user found the video would not play at all. Measured on the real
 * 143 MB file: Chromium fetched 74 MB and `loadedmetadata` never fired.
 *
 * Fixtures are generated so the test runs anywhere, and any real files passed on
 * the command line are checked as well — a synthetic file proves the rule, a
 * real one proves the rule applies to what people actually have.
 */
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  inspectVideo,
  isFragmented,
  readAtomOrder,
} from '../src/main/streamability.js'
import { planTranscode, transcodeToStreamable } from '../src/main/transcode.js'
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

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ske-frag-'))

try {
  const tools = await resolveTools()
  if (!tools) {
    console.error('SKIP: no ffmpeg/ffprobe available')
    process.exit(0)
  }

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

  // --- 1. a fragmented MP4 is detected and refused ----------------------
  console.log('— 分片 MP4 必须被识别 —')

  const frag = path.join(tmp, 'frag.mp4')
  await run(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    ...src, ...quality,
    '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
    frag,
  ])

  const fragAtoms = await readAtomOrder(frag)
  check('原子顺序里有 moof', fragAtoms.includes('moof'), fragAtoms.join(','))
  check('isFragmented 判定为 true', isFragmented(fragAtoms) === true)

  const fragVerdict = await inspectVideo(frag)
  check('分片 MP4 判定为 fatal/fragmented',
    fragVerdict.severity === 'fatal' && fragVerdict.reason === 'fragmented',
    JSON.stringify(fragVerdict))
  check('  verdict 标记了 fragmented', fragVerdict.fragmented === true)
  // The codecs inside are fine — that is why this slipped through before.
  check('  编码本身是可播的（说明只查编码不够）',
    fragVerdict.videoCodec === 'h264' && fragVerdict.audioCodec === 'aac',
    `${fragVerdict.videoCodec}/${fragVerdict.audioCodec}`)

  // --- 2. a normal MP4 is not flagged ----------------------------------
  console.log('')
  console.log('— 普通 MP4 不受影响 —')

  const normal = path.join(tmp, 'normal.mp4')
  await run(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    ...src, ...quality, '-movflags', '+faststart', normal,
  ])
  const normalAtoms = await readAtomOrder(normal)
  check('普通 MP4 没有 moof', !normalAtoms.includes('moof'), normalAtoms.join(','))
  const normalVerdict = await inspectVideo(normal)
  check('普通 MP4 判定可流式',
    normalVerdict.streamable === true, JSON.stringify(normalVerdict))
  check('  fragmented 为 false', normalVerdict.fragmented === false)

  // --- 3. the plan re-muxes, never re-encodes --------------------------
  console.log('')
  console.log('— 修复只需重封装 —')

  const fragPlan = planTranscode(fragVerdict)
  check('计划标记 unfragment', fragPlan.unfragment === true, JSON.stringify(fragPlan))
  check('  视频流直接复制（不重编码）', fragPlan.copyVideo === true)
  check('  音频流直接复制', fragPlan.copyAudio === true)

  // --- 4. the re-muxed output actually plays ---------------------------
  console.log('')
  console.log('— 重封装后必须可流式 —')

  const fixed = path.join(tmp, 'fixed.mp4')
  const started = Date.now()
  await transcodeToStreamable({ src: frag, dst: fixed, verdict: fragVerdict, durationSec: fragVerdict.durationSec })
  const elapsed = Date.now() - started

  const fixedAtoms = await readAtomOrder(fixed)
  check('重封装后没有 moof', !fixedAtoms.includes('moof'), fixedAtoms.join(','))
  check('  索引 moov 在 mdat 之前',
    fixedAtoms.indexOf('moov') !== -1 &&
      (fixedAtoms.indexOf('mdat') === -1 || fixedAtoms.indexOf('moov') < fixedAtoms.indexOf('mdat')),
    fixedAtoms.join(','))

  const fixedVerdict = await inspectVideo(fixed)
  check('重封装后判定可流式',
    fixedVerdict.streamable === true, JSON.stringify(fixedVerdict))
  check('  视频编码未变（说明是复制不是重编码）',
    fixedVerdict.videoCodec === fragVerdict.videoCodec,
    `${fragVerdict.videoCodec} -> ${fixedVerdict.videoCodec}`)
  check(`  耗时很短（${elapsed}ms，重封装不是重编码）`, elapsed < 15000, `${elapsed}ms`)

  // --- 5. any real files passed in --------------------------------------
  const realFiles = process.argv.slice(2).filter((a) => !a.startsWith('--'))
  if (realFiles.length) {
    console.log('')
    console.log('— 真实文件 —')
    for (const filePath of realFiles) {
      try {
        const verdict = await inspectVideo(filePath)
        const atoms = await readAtomOrder(filePath)
        console.log(
          `  ${path.basename(filePath)}: ${verdict.severity}/${verdict.reason || 'ok'}` +
            `  moof=${atoms.includes('moof')}  gop=${verdict.gopSec}s`,
        )
        check(`  ${path.basename(filePath)} 的分片标记与原子顺序一致`,
          Boolean(verdict.fragmented) === atoms.includes('moof'),
          `verdict=${verdict.fragmented} atoms=${atoms.includes('moof')}`)
      } catch (err) {
        check(`  ${path.basename(filePath)} 可分析`, false, err.message)
      }
    }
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
