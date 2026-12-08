/**
 * Streamability check: can this video play in the browser as it stands?
 *
 * The clients all play `.ske` through a decrypted HTTP range endpoint and hand
 * the result to a native `<video>` element — Chromium's decoder, not ours. So
 * "can this stream?" is not a question about our format at all: it is a
 * question about the container, the codecs inside it, and how the frames are
 * spaced.
 *
 * **Every threshold here is measured, not assumed.** Two scripts produce them:
 * `scripts/probe-codecs.mjs` asks this Electron build's own `canPlayType` and
 * `MediaSource.isTypeSupported`; `scripts/probe-seek.cjs` serves real files
 * over a throttled Range endpoint and records how many bytes Chromium had to
 * receive before a seek landed. Re-run both after an Electron upgrade.
 *
 * ## What actually decides whether seeking works
 *
 * Not the `moov` atom. An earlier version of this file judged seekability from
 * faststart, and measurement showed that to be wrong in both directions:
 *
 *   GOP=1s,  moov first  →  seek cost 192 KB of a 1.3 MB file  (15%)
 *   GOP=8s,  moov first  →  seek cost 1.0 MB of a 1.2 MB file  (86%)
 *   GOP=20s, moov first  →  seek cost 1.0 MB of a 1.2 MB file  (86%)
 *
 * All three are faststart files. The one that seeks instantly is the one with
 * dense keyframes. A seek must land on a keyframe, so a sparse GOP means
 * decoding forward from a distant keyframe — which in practice means fetching
 * everything in between. **Keyframe interval is the judgement; `moov` position
 * only decides how fast playback can *start*, and is reported separately.**
 *
 * ## Severity, not a boolean
 *
 *  - `fatal`    the file will not play at all (wrong container or codec);
 *  - `degraded` it plays, but seeking has to fetch most of the file first.
 *
 * A `degraded` file is not presented as broken, because it is not.
 */
import { execFile } from 'node:child_process'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { resolveTools } from './thumbnails.js'

const run = promisify(execFile)
const PROBE_TIMEOUT_MS = 20_000

/**
 * Longest keyframe interval that still seeks comfortably.
 *
 * Measured on a throttled link (see `verify-seek-judgement.cjs`):
 *
 *   GOP 1 s  →  seek 66–73 ms, fetched 19–36% of the file
 *   GOP 8 s  →  seek 343–392 ms, fetched 84–89% of the file
 *
 * The split is clean and it tracks the *interval*, not the byte count. An
 * earlier attempt gated on `gopSec × bitrate` and got it wrong: a 1 MB file with
 * an 8 s GOP still cost 392 ms, because the cost is decoding forward frame by
 * frame from the keyframe, not the number of bytes read.
 *
 * 5 s sits between the two measurements with margin on both sides.
 */
export const MAX_SEEK_GOP_SEC = 5

/**
 * Containers Chromium will play, as measured by `canPlayType`, with the codecs
 * each one actually accepts.
 *
 * MKV, TS, AVI, OGG/Theora and WMV all answer "" — even with H.264 inside.
 * Chromium's demuxer is the limit here, not the codec, which is why the matrix
 * is per container: H.264 is playable in MP4 and *not* in WebM, and Vorbis is
 * playable in WebM and not in MP4.
 *
 * `family` groups the names ffprobe uses for one demuxer. ffprobe reports
 * "matroska,webm" for both MKV and WebM, so the format name alone cannot tell
 * them apart — the extension decides, because that is also what the player is
 * served as its Content-Type (`media-router.js` maps extension → MIME).
 */
const CONTAINERS = {
  mp4: {
    family: 'iso',
    video: new Set(['h264', 'avc1', 'avc3', 'hevc', 'h265', 'hvc1', 'hev1', 'av1', 'av01', 'vp9', 'vp09']),
    audio: new Set(['aac', 'mp3', 'opus']),
    /** ISO-BMFF has an atom chain, so `moov` placement decides seeking. */
    atomBased: true,
  },
  m4v: { family: 'iso', video: null, audio: null, atomBased: true, aliasOf: 'mp4' },
  mov: { family: 'iso', video: null, audio: null, atomBased: true, aliasOf: 'mp4' },
  m4a: { family: 'iso', video: null, audio: null, atomBased: true, aliasOf: 'mp4' },
  '3gp': { family: 'iso', video: null, audio: null, atomBased: true, aliasOf: 'mp4' },
  webm: {
    family: 'matroska',
    video: new Set(['vp8', 'vp9', 'vp09', 'av1', 'av01']),
    audio: new Set(['opus', 'vorbis']),
    /**
     * EBML, not ISO-BMFF: there is no `moov` atom to find, and Matroska is
     * seekable from the header by design. Treating it as "no faststart" made
     * every WebM look degraded.
     */
    atomBased: false,
  },
}

/** Resolve a container entry, following the ISO-BMFF aliases. */
function containerProfile(ext) {
  const entry = CONTAINERS[ext]
  if (!entry) return null
  if (entry.aliasOf) return CONTAINERS[entry.aliasOf]
  return entry
}

/**
 * What the transcoder may copy into an MP4 target.
 *
 * Separate from the judge's per-container sets on purpose: the transcoder always
 * writes MP4, so "Chromium plays Vorbis" (true, inside WebM) must not be read as
 * "copy Vorbis into MP4" (false).
 */
export const MP4_VIDEO_CODECS = CONTAINERS.mp4.video
export const MP4_AUDIO_CODECS = CONTAINERS.mp4.audio

/** Extensions that are video as far as this check is concerned. */
const VIDEO_EXT = new Set([
  'mp4', 'm4v', 'mov', 'mkv', 'avi', 'webm', 'ts', 'm2ts', 'flv',
  'wmv', 'mpg', 'mpeg', '3gp', 'ogv', 'rmvb', 'asf', 'vob', 'mts',
])

/** Atoms that may legally precede `moov` without breaking faststart. */
const LEADING_ATOMS = new Set(['ftyp', 'free', 'skip', 'wide', 'styp'])

/**
 * ffprobe format names that mean "the bytes really are ISO-BMFF".
 *
 * Used to overrule a wrong extension. Deliberately excludes `matroska`, which
 * ffprobe reports as "matroska,webm" for MKV and WebM alike — treating that as
 * evidence of a playable container would let an MKV through.
 */
const ISO_BMFF_FORMATS = new Set(['mp4', 'm4v', 'mov', 'm4a', '3gp', '3g2', 'mj2'])

export function isVideoFile(filePath) {
  return VIDEO_EXT.has(path.extname(filePath).slice(1).toLowerCase())
}

/**
 * Read the top-level atom order of an ISO-BMFF file.
 *
 * Stops as soon as `moov` is seen, so for a normal faststart file this reads a
 * few kilobytes. A fragmented file has no single `moov` covering the media —
 * `moof`/`mdat` pairs repeat instead — so the walk keeps going until it either
 * finds `moof` or hits the cap.
 *
 * The cap is a count, not a byte budget, because the interesting atoms are
 * small: a fragmented file's `moof` boxes are a few hundred bytes each, and a
 * feature film has thousands of them. Reading the first 32 atoms of a real
 * 143 MB fragmented file showed only `ftyp`/`moov`/`moof`/`mdat` once — enough
 * to see it, but a file with a large `free` or `wide` prefix could hide it.
 *
 * @returns {Promise<string[]>} atom fourccs in file order
 */
export async function readAtomOrder(filePath, { maxAtoms = 512 } = {}) {
  const handle = await fsp.open(filePath, 'r')
  const atoms = []
  try {
    let offset = 0
    const stat = await handle.stat()
    for (let i = 0; i < maxAtoms; i += 1) {
      if (offset + 8 > stat.size) break

      const head = Buffer.alloc(16)
      const { bytesRead } = await handle.read(head, 0, 16, offset)
      if (bytesRead < 8) break

      let size = head.readUInt32BE(0)
      const type = head.subarray(4, 8).toString('latin1')
      if (!/^[\x20-\x7e]{4}$/.test(type)) break

      atoms.push(type)

      if (size === 1) {
        // 64-bit size follows the type.
        if (bytesRead < 16) break
        size = Number(head.readBigUInt64BE(8))
      } else if (size === 0) {
        // "To end of file": nothing can follow, so stop here.
        break
      }
      if (size < 8) break
      offset += size

      // A `moov` normally ends the search: in a plain MP4 it holds the whole
      // index, and whatever follows is `mdat`. But a *fragmented* file puts a
      // small `moov` (init segment) first and then repeats `moof`/`mdat` — so
      // stopping at `moov` is exactly how the fragmentation went unnoticed on a
      // real 143 MB file. Peek one more atom before concluding.
      // One `moof` is proof enough; there is no need to walk the rest.
      if (type === 'moof') break

      if (type === 'moov') {
        if (offset + 8 > stat.size) break
        const peek = Buffer.alloc(8)
        const { bytesRead: peeked } = await handle.read(peek, 0, 8, offset)
        if (peeked < 8) break
        const nextType = peek.subarray(4, 8).toString('latin1')
        if (nextType !== 'moof') break
      }
    }
  } finally {
    await handle.close()
  }
  return atoms
}

/**
 * Whether the index precedes the media data.
 *
 * `true` when `moov` appears before any `mdat`, which is what ffmpeg's
 * `-movflags +faststart` produces. A file without it still *plays* — the
 * browser issues a range request for the tail to find the index — but every
 * seek has to wait for the whole file, so it is reported as degraded rather
 * than broken.
 */
export function hasFaststart(atomOrder) {
  const moov = atomOrder.indexOf('moov')
  if (moov === -1) return false
  const mdat = atomOrder.indexOf('mdat')
  if (mdat === -1) return true
  return moov < mdat
}

/**
 * Whether the file is a fragmented MP4.
 *
 * A fragmented file repeats `moof`/`mdat` pairs instead of one `moov` holding
 * every sample index. It is a perfectly valid MP4 — ffprobe reads it, ffmpeg
 * copies it — but Chromium's `<video>` element cannot play it from a plain
 * HTTP range endpoint: there is no `sidx` to seek with, so the player walks
 * forward issuing range request after range request looking for one.
 *
 * Measured on a real 143 MB file with this layout: 74 MB fetched, then
 * `loadedmetadata` never fired at all (`readyState` stayed 0). That is the
 * "does not play online at all" case, and it is invisible to every codec and
 * keyframe check.
 *
 * Detected from the atom order rather than from `format_name`, because ffprobe
 * reports a fragmented MP4 as plain `mp4` — the layout is the only evidence.
 */
export function isFragmented(atomOrder) {
  return atomOrder.includes('moof')
}

/**
 * Measure the keyframe interval, in seconds.
 *
 * Reads the video stream's packet list and takes the median gap between
 * keyframes. The median rather than the max: an encoder may drop an extra
 * keyframe anywhere (a scene cut, a forced IDR), and a single short gap must not
 * be read as "this file seeks well" any more than a single long one should
 * condemn it.
 *
 * Costs one pass over the packet index — a few hundred milliseconds for a
 * feature film, because ffprobe reads the index, not the frames.
 *
 * A file with a single keyframe is the *worst* case, not an unknown one: it
 * means the whole thing is one GOP. That case is reported as an interval equal
 * to the duration, which is a lower bound the caller can trust.
 *
 * @param {string} filePath
 * @param {{ durationSec?: number, maxFrames?: number }} [options]
 * @returns {Promise<{ gopSec: number, keyframes: number, sampled: boolean }>}
 *   `sampled` says whether the number is measured rather than assumed.
 */
export async function measureGop(filePath, { durationSec = 0, maxFrames = 4000 } = {}) {
  const tools = await resolveTools()
  if (!tools) return { gopSec: 0, keyframes: 0, sampled: false }

  let stdout
  try {
    const result = await run(
      tools.ffprobe,
      [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'packet=pts_time,flags',
        '-of', 'csv=p=0',
        filePath,
      ],
      { timeout: PROBE_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 },
    )
    stdout = result.stdout
  } catch {
    return { gopSec: 0, keyframes: 0, sampled: false }
  }

  const times = []
  let frames = 0
  let lastPts = 0
  for (const line of stdout.split('\n')) {
    if (!line) continue
    // "12.345000,K__" — the flag field marks a keyframe with a leading K.
    const comma = line.indexOf(',')
    if (comma === -1) continue
    const at = Number.parseFloat(line.slice(0, comma))
    if (Number.isFinite(at)) lastPts = at
    const flag = line.slice(comma + 1)
    frames += 1
    if (frames > maxFrames) break
    if (!flag.startsWith('K')) continue
    if (Number.isFinite(at)) times.push(at)
  }

  if (times.length >= 2) {
    const gaps = []
    for (let i = 1; i < times.length; i += 1) {
      const gap = times[i] - times[i - 1]
      if (gap > 0) gaps.push(gap)
    }
    if (gaps.length) {
      gaps.sort((a, b) => a - b)
      return { gopSec: gaps[Math.floor(gaps.length / 2)], keyframes: times.length, sampled: true }
    }
  }

  // One keyframe (or none found but frames present): the entire file is a
  // single GOP, so the interval is at least its duration. Reporting "unknown"
  // here would let the worst-encoded files through as fine.
  if (times.length === 1) {
    const span = durationSec > 0 ? durationSec : lastPts
    if (span > 0) return { gopSec: span, keyframes: 1, sampled: true }
  }

  return { gopSec: 0, keyframes: times.length, sampled: false }
}

function normalizeCodec(name) {
  return String(name || '').toLowerCase().trim()
}

/**
 * Decide whether a probed file can be streamed by the clients as-is.
 *
 * Pure: takes the ffprobe JSON plus the atom order, returns a verdict. Split
 * out from [inspectVideo] so it can be tested without spawning ffprobe.
 *
 * The verdict carries a `severity`:
 *   `'ok'`       plays and seeks properly;
 *   `'degraded'` plays, but seeking needs the whole file first;
 *   `'fatal'`    will not play.
 *
 * @param {object} info ffprobe `-show_streams -show_format` output
 * @param {string[]} atomOrder from [readAtomOrder]
 * @param {string} filePath used only to name the container in the verdict
 */
/**
 * Decide whether a probed file can be streamed by the clients as-is.
 *
 * Pure: takes the ffprobe JSON, the atom order and the measured keyframe
 * interval, returns a verdict. Split out from [inspectVideo] so it can be
 * tested without spawning ffprobe.
 *
 * The verdict carries a `severity`:
 *   `'ok'`       plays and seeks properly;
 *   `'degraded'` plays, but seeking fetches most of the file first;
 *   `'fatal'`    will not play.
 *
 * @param {object} info ffprobe `-show_streams -show_format` output
 * @param {string[]} atomOrder from [readAtomOrder]
 * @param {string} filePath used only to name the container in the verdict
 * @param {{ gopSec?: number, keyframes?: number, sampled?: boolean }} [gop]
 *   from [measureGop]. `sampled: false` means the interval could not be
 *   measured, and the verdict then says `gopKnown: false` rather than guessing.
 */
export function judgeStreamability(info, atomOrder, filePath = '', gop = null) {
  const streams = Array.isArray(info?.streams) ? info.streams : []
  const formatName = normalizeCodec(info?.format?.format_name)
  const ext = path.extname(filePath).slice(1).toLowerCase()

  // A cover-art stream is not a video track; ignoring that made audio files
  // with embedded art look like videos.
  const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
  const audio = streams.find((s) => s.codec_type === 'audio')

  const videoCodec = normalizeCodec(video?.codec_name)
  const audioCodec = normalizeCodec(audio?.codec_name)

  if (!video) {
    return {
      streamable: false,
      severity: 'fatal',
      reason: 'no-video',
      container: ext || formatName,
      videoCodec: '',
      audioCodec,
      faststart: false,
      gopSec: 0,
      gopKnown: false,
    }
  }

  /**
   * Which container profile applies.
   *
   * The extension decides first, because that is what the player is served as
   * its Content-Type (`media-router.js` maps extension → MIME).
   *
   * The one case where the extension is allowed to be wrong is a file that
   * ffprobe positively identifies as ISO-BMFF: an `.mkv` that actually holds an
   * MP4 is common in a hand-curated library, and it plays. Everything else is
   * taken at its extension, and MKV in particular is *not* upgraded to WebM on
   * the strength of ffprobe's "matroska,webm" — that string covers both, and
   * guessing WebM there would wave an unplayable file through.
   */
  const formatParts = formatName.split(',').map((name) => name.trim())
  const probedAsIsoBmff = formatParts.some((name) => ISO_BMFF_FORMATS.has(name))

  let profile = containerProfile(ext)
  let containerName = ext

  if (!profile && probedAsIsoBmff) {
    containerName = 'mp4'
    profile = containerProfile('mp4')
  } else if (!profile) {
    // Name the container as precisely as ffprobe allows, for the message only.
    containerName = ext || (formatParts.includes('matroska') ? 'matroska' : formatName)
  }

  const gopSec = Number(gop?.gopSec) || 0
  const gopKnown = Boolean(gop?.sampled) && gopSec > 0

  // How much data sits between two keyframes. Reported for diagnostics only —
  // it is *not* what the verdict is based on: measurement showed a 1 MB file
  // with an 8 s GOP still took 392 ms to seek, so the interval itself is the
  // signal and the byte count adds nothing.
  const durationSec = Number(info?.format?.duration) || 0
  const sizeBytes = Number(info?.format?.size) || 0
  const bitrate = durationSec > 0 && sizeBytes > 0 ? sizeBytes / durationSec : 0
  const seekFetchBytes = bitrate > 0 ? gopSec * bitrate : 0

  const verdict = {
    streamable: true,
    severity: 'ok',
    reason: '',
    container: containerName,
    videoCodec,
    audioCodec,
    /**
     * How fast playback can *start*. Reported for information: a file without
     * faststart has to be fetched to the end before the first frame, but it
     * still plays. Only meaningful for ISO-BMFF; Matroska/WebM put their
     * index up front by design.
     */
    faststart: profile?.atomBased ? hasFaststart(atomOrder) : true,
    /**
     * Fragmented MP4: no single index, so Chromium cannot seek it over HTTP at
     * all. Fatal for playback, not merely slow — see [isFragmented].
     */
    fragmented: isFragmented(atomOrder),
    /** Measured keyframe interval: the number that decides seek quality. */
    gopSec,
    gopKnown,
    /** Estimated bytes a seek must decode past, for the message and tests. */
    seekFetchBytes,
    width: Number(video.width) || 0,
    height: Number(video.height) || 0,
  }

  // The verdict carries the measured GOP even when the file is fatal, because
  // the transcoder reads it to decide whether the video stream can be copied.
  if (!profile) {
    return { ...verdict, streamable: false, severity: 'fatal', reason: 'container' }
  }
  // Fragmented MP4 cannot be played over a range endpoint at all, whatever the
  // codecs are: measured on a real file, Chromium fetched 74 MB and never even
  // fired `loadedmetadata`. Checked before the codec rules because it is a
  // layout problem, and the codecs inside a fragmented file are usually fine —
  // which is exactly why this went unnoticed.
  if (verdict.fragmented) {
    return { ...verdict, streamable: false, severity: 'fatal', reason: 'fragmented' }
  }
  if (!profile.video.has(videoCodec)) {
    return { ...verdict, streamable: false, severity: 'fatal', reason: 'video-codec' }
  }
  // A file with no audio track is fine; one with an undecodable track is not,
  // because it plays silently and looks like a bug rather than a codec choice.
  if (audio && !profile.audio.has(audioCodec)) {
    return { ...verdict, streamable: false, severity: 'fatal', reason: 'audio-codec' }
  }

  // The seek judgement. Measured keyframe interval, not the `moov` atom — see
  // the module comment for the numbers that settled that.
  //
  // A long interval only matters if the file is long enough for skipping past it
  // to be worth anything. A clip under ~6 s is exempt: there is nothing to skip
  // to, and a re-encode would be pure waste.
  //
  // Deliberately *not* exempting "a file that is one big GOP". Measurement
  // showed an 8 s clip encoded as a single GOP still cost 391 ms to seek and
  // pulled 89% of the file — the player decodes the whole GOP from the start
  // regardless of how short the file is. That is exactly the case worth warning
  // about.
  const tooShortToMatter = durationSec > 0 && durationSec <= MAX_SEEK_GOP_SEC * 1.2
  if (gopKnown && gopSec > MAX_SEEK_GOP_SEC && !tooShortToMatter) {
    return { ...verdict, streamable: false, severity: 'degraded', reason: 'keyframes' }
  }

  // `faststart` is reported in the verdict but does **not** make a file
  // degraded. Measured on a throttled link, a dense-GOP file without it started
  // in 54 ms and sought in 72 ms — indistinguishable from the faststart version
  // (57 ms / 70 ms), because the player just issues one extra range request for
  // the tail. Flagging it produced exactly the complaint this check must avoid:
  // a file that works fine being reported as a problem. It is kept in the
  // verdict as information, and it is still what a re-mux fixes.
  return verdict
}

/**
 * Whether ffprobe's container name means "ISO-BMFF", which is the only layout
 * [readAtomOrder] understands.
 *
 * This has to be decided from the probed format rather than the file extension:
 * a `.mkv` that actually holds an MP4 is common in a hand-curated library, and
 * gating the atom walk on the extension would report it as not-faststart.
 */
function isIsoBmff(formatName) {
  const name = String(formatName || '')
  return name.split(',').some((part) =>
    ['mp4', 'm4v', 'mov', 'm4a', '3gp'].includes(part.trim()),
  )
}

/**
 * Probe one file and judge it.
 *
 * Never throws for an unreadable file: returns a verdict with `streamable:
 * false` and `reason: 'unreadable'`, because the caller is a dialog that has to
 * say something either way. A missing ffprobe is the one exception — that is a
 * broken install, not a property of the file.
 *
 * @returns {Promise<object>} the verdict from [judgeStreamability], plus
 *   `durationSec`, `sizeBytes` and `probed`
 */
export async function inspectVideo(filePath) {
  const tools = await resolveTools()
  if (!tools) throw new Error('ffprobe is unavailable')

  let stat
  try {
    stat = await fsp.stat(filePath)
  } catch {
    return {
      streamable: false, severity: 'fatal', reason: 'unreadable', probed: false,
      container: '', videoCodec: '', audioCodec: '', faststart: false,
      sizeBytes: 0, durationSec: 0,
    }
  }

  let info
  try {
    const { stdout } = await run(
      tools.ffprobe,
      [
        '-v', 'error',
        '-print_format', 'json',
        '-show_streams',
        '-show_format',
        filePath,
      ],
      { timeout: PROBE_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
    )
    info = JSON.parse(stdout)
  } catch {
    return {
      streamable: false, severity: 'fatal', reason: 'unreadable', probed: false,
      container: '', videoCodec: '', audioCodec: '', faststart: false,
      sizeBytes: stat.size, durationSec: 0,
    }
  }

  // Walk the atom chain whenever the bytes really are ISO-BMFF, whatever the
  // file is called. For anything else the container verdict already fails and
  // walking the bytes would only be noise.
  const atoms = isIsoBmff(info?.format?.format_name)
    ? await readAtomOrder(filePath).catch(() => [])
    : []

  // Measure the keyframe interval whenever there is a video stream to measure.
  // It must not be gated on the *verdict*: a file rejected for its container
  // still has a GOP, and the transcoder needs that number to decide whether it
  // can copy the video stream. Skipping the scan for fatal files meant an MKV
  // with H.264 got its sparse GOP copied straight into the output.
  let gop = null
  const hasVideo = Array.isArray(info?.streams) &&
    info.streams.some((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
  if (hasVideo) {
    gop = await measureGop(filePath, {
      durationSec: Number(info?.format?.duration) || 0,
    }).catch(() => null)
  }

  const verdict = judgeStreamability(info, atoms, filePath, gop)
  return {
    ...verdict,
    probed: true,
    sizeBytes: stat.size,
    durationSec: Number(info?.format?.duration) || 0,
  }
}
