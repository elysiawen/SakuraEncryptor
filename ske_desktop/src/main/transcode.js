/**
 * Transcode a video into something the clients can stream.
 *
 * Only ever called because [streamability.js] said a file cannot play as-is,
 * and only after the user agreed: transcoding rewrites the media, so it is
 * never something this app does silently.
 *
 * The output is chosen to satisfy every rule the check enforces at once:
 *
 *   container  MP4 (`-movflags +faststart` puts `moov` first)
 *   video      H.264 High, CRF-based, `yuv420p` so every decoder takes it
 *   audio      AAC-LC, or dropped when the source has none
 *
 * Two decisions worth knowing about:
 *
 *  - **Copy the streams when they are already right.** A file that only fails
 *    the faststart rule is re-muxed (`-c copy`) in seconds instead of being
 *    re-encoded for an hour. The plan comes from the probe, not from guessing.
 *  - **Never overwrite the source.** The output is a sibling temp file that the
 *    upload queue consumes; the user's original is untouched whatever happens.
 */
import { execFile } from 'node:child_process'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { MAX_SEEK_GOP_SEC, MP4_AUDIO_CODECS, MP4_VIDEO_CODECS } from './streamability.js'
import { resolveTools } from './thumbnails.js'

const run = promisify(execFile)

/** ffmpeg exits non-zero on warnings we do not care about; keep the tail. */
const PROGRESS_RE = /time=(\d+):(\d+):(\d+\.\d+)/

/** H.264 CRF: 23 is visually transparent for most content and keeps files sane. */
const DEFAULT_CRF = 23
const DEFAULT_PRESET = 'medium'

/**
 * What to do for a given verdict.
 *
 * The goal is the smallest change that makes the file play, not "make
 * everything H.264". Re-encoding a VP9/Opus WebM that Chromium already plays
 * would cost an hour and lose quality for nothing, so the plan copies whatever
 * the player already accepts.
 *
 * **Exception: keyframe spacing.** A file whose only problem is `keyframes`
 * cannot be fixed by copying — the frames have to be re-encoded to insert
 * keyframes closer together. Copying there would produce a file that still
 * seeks badly, which is the worst outcome available: the user waits through a
 * transcode and gets the same complaint back.
 *
 * @param {object} verdict from [inspectVideo]
 * @returns {{ copyVideo: boolean, copyAudio: boolean, dropAudio: boolean, keyframeSec: number }}
 *   `keyframeSec` is the interval to force on a re-encode; `0` means "leave the
 *   encoder's default alone".
 */
export function planTranscode(verdict) {
  const video = String(verdict?.videoCodec || '').toLowerCase()
  const audio = String(verdict?.audioCodec || '').toLowerCase()

  // Which codecs the browser accepts depends on the container, and the target
  // is always MP4 here — so a WebM-only codec such as Vorbis has to be
  // re-encoded even though Chromium plays it fine inside WebM.
  let copyVideo = MP4_VIDEO_CODECS.has(video)
  const copyAudio = MP4_AUDIO_CODECS.has(audio)

  // Re-encode the video whenever its keyframe spacing is a problem — not only
  // when that was the *reason* the file was flagged. A file can be flagged for
  // its container and still have a sparse GOP (an MKV with H.264 is the common
  // case): copying the stream would carry the flaw into the output, and the
  // user would wait through a transcode and get the same complaint back.
  const sparseGop = Number(verdict?.gopSec) > MAX_SEEK_GOP_SEC
  if (sparseGop) copyVideo = false

  return {
    copyVideo,
    copyAudio,
    // No audio track at all: do not invent one.
    dropAudio: !audio,
    // Force a dense GOP whenever the video is being re-encoded, so the output
    // seeks well even if the encoder's default would have been coarse.
    keyframeSec: copyVideo ? 0 : 1,
    /**
     * A fragmented MP4 only needs re-muxing: `-movflags +faststart` writes a
     * normal single-index file, and every frame can be copied. Nothing about
     * the media changes, so this stays a few-second operation even on a
     * feature-length file.
     */
    unfragment: Boolean(verdict?.fragmented),
  }
}

function parseProgress(text, durationSec) {
  const match = PROGRESS_RE.exec(text)
  if (!match || !durationSec) return null
  const [, h, m, s] = match
  const seconds = Number(h) * 3600 + Number(m) * 60 + Number(s)
  return Math.min(1, Math.max(0, seconds / durationSec))
}

/**
 * Transcode `src` into a streamable MP4 at `dst`.
 *
 * @param {object} options
 * @param {string} options.src
 * @param {string} options.dst
 * @param {object} options.verdict the verdict that justified this call
 * @param {number} [options.durationSec] for progress reporting
 * @param {number} [options.crf]
 * @param {string} [options.preset]
 * @param {(ratio: number) => void} [options.onProgress] 0..1, best effort
 * @param {AbortSignal} [options.signal]
 */
export async function transcodeToStreamable({
  src,
  dst,
  verdict,
  durationSec = 0,
  crf = DEFAULT_CRF,
  preset = DEFAULT_PRESET,
  onProgress,
  signal,
}) {
  const tools = await resolveTools()
  if (!tools) throw new Error('ffmpeg is unavailable')

  const plan = planTranscode(verdict)
  await fsp.mkdir(path.dirname(dst), { recursive: true })

  const args = ['-hide_banner', '-nostdin', '-y', '-i', src]

  if (plan.copyVideo) {
    args.push('-c:v', 'copy')
  } else {
    args.push(
      '-c:v', 'libx264',
      '-preset', preset,
      '-crf', String(crf),
      // 4:2:0 8-bit is the only chroma layout every hardware decoder accepts.
      '-pix_fmt', 'yuv420p',
      // Half the width/height must be even for yuv420p; odd dimensions are
      // common in phone captures and would otherwise fail the encode.
      '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
    )
    if (plan.keyframeSec > 0) {
      // Force a keyframe every N seconds. Without this the encoder's default
      // (often 250 frames, i.e. 8 s at 30 fps) reproduces exactly the problem
      // the transcode was meant to fix.
      args.push(
        '-force_key_frames', `expr:gte(t,n_forced*${plan.keyframeSec})`,
        '-sc_threshold', '0',
      )
    }
  }

  if (plan.dropAudio) {
    args.push('-an')
  } else if (plan.copyAudio) {
    args.push('-c:a', 'copy')
  } else {
    args.push('-c:a', 'aac', '-b:a', '192k', '-ac', '2')
  }

  // `+faststart` puts `moov` before `mdat`, so playback can start without
  // reading to the end. Measured cost of omitting it is small, but it is free
  // here and it is what a re-mux exists to fix.
  args.push('-movflags', '+faststart', '-f', 'mp4', dst)

  return new Promise((resolve, reject) => {
    const child = execFile(tools.ffmpeg, args, { maxBuffer: 16 * 1024 * 1024 }, (err) => {
      signal?.removeEventListener?.('abort', onAbort)
      if (err) {
        if (signal?.aborted) {
          reject(new Error('cancelled'))
          return
        }
        reject(new Error(err.message))
        return
      }
      resolve({ dst, copyVideo: plan.copyVideo, copyAudio: plan.copyAudio })
    })

    function onAbort() {
      child.kill('SIGKILL')
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })

    // ffmpeg writes progress to stderr; this is a best-effort bar, not a
    // contract — a null ratio simply leaves the UI's bar where it was.
    child.stderr?.on('data', (chunk) => {
      const ratio = parseProgress(String(chunk), durationSec)
      if (ratio !== null) onProgress?.(ratio)
    })
  })
}
