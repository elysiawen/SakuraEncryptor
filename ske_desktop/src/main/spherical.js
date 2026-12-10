/**
 * What a video says about its projection, stereo layout and starting direction.
 *
 * A 360°/VR recording carries that fact in the file itself, in one of two
 * spellings:
 *
 *   - ISO-BMFF (MP4/MOV): the `sv3d` box, holding `svhd`, `proj` (with `prhd`
 *     for the pose and `equi`/`cbmp` for the projection), plus `st3d` for the
 *     stereo layout. This is "Spherical Video V2", and it is what phones, VR180
 *     cameras and most stitchers write.
 *   - The older Google XMP blob ("Spherical Video V1"), carried in a `uuid` box
 *     and readable as plain XML: `Spherical:ProjectionType`,
 *     `Spherical:StereoMode`, `Spherical:InitialViewHeadingDegrees`.
 *
 * Both are read here directly from the `moov` box over HTTP range requests. That
 * is deliberate: ffprobe is a second opinion (and the only one that understands
 * Matroska's `ProjectionType`), but it is a process to spawn and a binary to
 * find, and when it is missing the viewer silently falls back to rendering a
 * side-by-side frame as one wide panorama — which looks like the app "opening at
 * the wrong angle" rather than like a missing probe. Boxes are cheap to read and
 * cannot go missing.
 *
 * The URL is the loopback media endpoint, so an encrypted container is probed
 * after decryption and the plaintext still never reaches the disk.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolveTools } from './thumbnails.js'

const run = promisify(execFile)
const PROBE_TIMEOUT_MS = 15_000
const RANGE_TIMEOUT_MS = 8_000
/** Top-level boxes walked before giving up on finding `moov`. */
const BOX_WALK_LIMIT = 64
/** A `moov` bigger than this is not worth downloading to read two integers. */
const MOOV_MAX_BYTES = 32 * 1024 * 1024

/** ffprobe's names for the projection, mapped onto what the viewer renders. */
const PROJECTIONS = {
  equirectangular: 'equirect',
  equirect: 'equirect',
  cubemap: 'cubemap',
  'cubemap (3x2)': 'cubemap',
}

const SIDE_BY_SIDE = /side[\s-]*by[\s-]*side|left[\s-]*right|right[\s-]*left|sbs|left-right/i
const TOP_BOTTOM = /top[\s-]*bottom|bottom[\s-]*top|over[\s-]*under|tab|top-bottom/i

/** Boxes whose payload is more boxes, so the walk can descend into them. */
const CONTAINERS = new Set([
  'moov', 'trak', 'mdia', 'minf', 'stbl', 'udta', 'meta', 'edts',
  'mvex', 'moof', 'traf', 'sv3d', 'proj',
])

function asText(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

/** 16.16 fixed point degrees, which is how `prhd` and the XMP both read. */
function fixed16(buffer, offset) {
  return buffer.readInt32BE(offset) / 65536
}

/**
 * Walk ISO-BMFF boxes, descending into containers.
 *
 * @param {Buffer} buffer
 * @returns {Generator<{ type: string, body: number, end: number }>}
 */
function* walkBoxes(buffer, start = 0, end = buffer.length, depth = 0) {
  if (depth > 8) return
  let offset = start
  while (offset + 8 <= end) {
    let size = buffer.readUInt32BE(offset)
    const type = buffer.toString('latin1', offset + 4, offset + 8)
    let header = 8
    if (size === 1) {
      if (offset + 16 > end) return
      size = buffer.readUInt32BE(offset + 8) * 2 ** 32 + buffer.readUInt32BE(offset + 12)
      header = 16
    } else if (size === 0) {
      size = end - offset
    }
    if (size < header || offset + size > end) return

    const body = offset + header
    const bodyEnd = offset + size
    yield { type, body, end: bodyEnd }

    if (CONTAINERS.has(type)) {
      // `meta` is a FullBox: its children start after the version/flags word.
      yield* walkBoxes(buffer, type === 'meta' ? body + 4 : body, bodyEnd, depth + 1)
    }
    offset += size
  }
}

/** The first box of [type], or null. */
function findBox(buffer, type) {
  for (const box of walkBoxes(buffer)) {
    if (box.type === type) return box
  }
  return null
}

/** Read a `Spherical:` field from the V1 XMP, as an element or an attribute. */
function xmpField(text, name) {
  const element = new RegExp(`<Spherical:${name}>\\s*([^<]+?)\\s*</Spherical:${name}>`, 'i')
  const attribute = new RegExp(`Spherical:${name}\\s*=\\s*["']([^"']+)["']`, 'i')
  const match = element.exec(text) || attribute.exec(text)
  return match ? match[1].trim() : ''
}

function xmpNumber(text, name) {
  const value = Number(xmpField(text, name))
  return Number.isFinite(value) ? value : null
}

/**
 * Everything a `moov` box claims about the stream's projection.
 *
 * Never throws: a buffer that is not a movie, or a movie with no spherical
 * metadata, both answer `null`.
 *
 * @param {Buffer} buffer the contents of a `moov` box
 * @returns {{
 *   projection: 'equirect'|'cubemap'|'',
 *   stereo: 'sbs'|'tb'|'',
 *   eye: 'left'|'right'|'',
 *   pose: { yaw: number, pitch: number, roll: number } | null,
 *   source: 'boxes'|'xmp',
 * } | null}
 */
export function parseSphericalMetadata(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) return null

  let projection = ''
  let stereo = ''
  let eye = ''
  let pose = null
  let source = ''

  for (const box of walkBoxes(buffer)) {
    if (box.type === 'st3d' && box.end - box.body >= 5) {
      // FullBox header, then one byte of mode. ISO-BMFF numbers the layouts
      // the same way the XMP spells them out.
      const mode = buffer[box.body + 4]
      if (mode === 1) stereo = 'tb'
      else if (mode === 2) stereo = 'sbs'
      else if (mode === 3) {
        stereo = 'sbs'
        eye = 'right'
      }
      if (stereo) source = 'boxes'
    }
    if (box.type === 'equi') {
      projection = 'equirect'
      source = 'boxes'
    }
    if (box.type === 'cbmp') {
      projection = 'cubemap'
      source = 'boxes'
    }
    if (box.type === 'prhd' && box.end - box.body >= 16) {
      // version/flags, then pose yaw, pitch and roll as 16.16 degrees.
      pose = {
        yaw: fixed16(buffer, box.body + 4),
        pitch: fixed16(buffer, box.body + 8),
        roll: fixed16(buffer, box.body + 12),
      }
      source = 'boxes'
    }
  }

  // The V1 blob is plain XML inside a `uuid` box, so it reads as text. Only
  // worth decoding a buffer that actually looks like it holds one.
  const text = buffer.toString('latin1')
  if (text.includes('Spherical:')) {
    const v1Projection = asText(xmpField(text, 'ProjectionType'))
    if (!projection && v1Projection) {
      projection = PROJECTIONS[v1Projection] || ''
      if (projection) source = source || 'xmp'
    }
    const v1Stereo = xmpField(text, 'StereoMode')
    if (!stereo && v1Stereo) {
      if (SIDE_BY_SIDE.test(v1Stereo)) stereo = 'sbs'
      else if (TOP_BOTTOM.test(v1Stereo)) stereo = 'tb'
      if (stereo) source = source || 'xmp'
    }
    if (!pose) {
      const yaw = xmpNumber(text, 'InitialViewHeadingDegrees')
      const pitch = xmpNumber(text, 'InitialViewPitchDegrees')
      const roll = xmpNumber(text, 'InitialViewRollDegrees')
      if (yaw !== null || pitch !== null || roll !== null) {
        pose = { yaw: yaw ?? 0, pitch: pitch ?? 0, roll: roll ?? 0 }
        source = source || 'xmp'
      }
    }
  }

  if (!projection && !stereo && !pose) return null
  return { projection, stereo, eye, pose, source }
}

/** One HTTP range, with the server's answer checked rather than trusted. */
async function fetchRange(url, start, end) {
  const response = await fetch(url, {
    headers: { Range: `bytes=${start}-${end}` },
    signal: AbortSignal.timeout(RANGE_TIMEOUT_MS),
  })
  if (response.status !== 206 && response.status !== 200) {
    throw new Error(`HTTP ${response.status}`)
  }
  const body = Buffer.from(await response.arrayBuffer())
  // A server that ignores Range replays the file from byte zero, which would
  // silently shift every box boundary; only the first request may do that.
  if (response.status === 200 && start !== 0) throw new Error('range unsupported')
  return body
}

/**
 * Download the `moov` box by walking the top-level box sizes.
 *
 * @returns {Promise<Buffer|null>} the box, or null when it cannot be found
 */
export async function readMoovBuffer(url) {
  let offset = 0
  for (let step = 0; step < BOX_WALK_LIMIT; step += 1) {
    const head = await fetchRange(url, offset, offset + 15)
    if (head.length < 8) return null

    let size = head.readUInt32BE(0)
    const type = head.toString('latin1', 4, 8)
    let header = 8
    if (size === 1) {
      if (head.length < 16) return null
      size = head.readUInt32BE(8) * 2 ** 32 + head.readUInt32BE(12)
      header = 16
    } else if (size === 0) {
      // "To end of file": only a final `mdat` is written that way, and there is
      // nothing after it to read.
      return null
    }
    if (size < header) return null

    if (type === 'moov') {
      if (size > MOOV_MAX_BYTES) return null
      return fetchRange(url, offset, offset + size - 1)
    }
    offset += size
  }
  return null
}

/**
 * The projection, stereo layout and pose a probed stream declares.
 *
 * @returns {{
 *   projection: 'equirect'|'cubemap'|'',
 *   stereo: 'sbs'|'tb'|'',
 *   eye: 'left'|'right'|'',
 *   pose: { yaw: number, pitch: number, roll: number } | null,
 * } | null}
 *   `null` when the file claims nothing — an ordinary flat video, which is a
 *   valid answer rather than a failure.
 */
function describeStream(stream) {
  const sideData = Array.isArray(stream.side_data_list) ? stream.side_data_list : []

  const spherical = sideData.find((entry) => /spherical/i.test(asText(entry.side_data_type)))
  const stereo3d =
    sideData.find((entry) => /stereo/i.test(asText(entry.side_data_type))) || {}

  const projection = PROJECTIONS[asText(spherical?.projection)] || ''

  // `stereo3d` is a stream field on ISO-BMFF; Matroska reports the same thing
  // as side data. Both spell it as prose ("side by side (left eye first)").
  const stereoText = asText(stereo3d.type) || asText(stream.stereo3d)
  let stereo = ''
  if (SIDE_BY_SIDE.test(stereoText)) stereo = 'sbs'
  else if (TOP_BOTTOM.test(stereoText)) stereo = 'tb'

  if (!projection && !stereo) return null
  return { projection, stereo, eye: '', pose: null }
}

/** ffprobe's opinion, which is the only one that reads Matroska. */
async function probeStream(url) {
  const tools = await resolveTools().catch(() => null)
  if (!tools) return null

  let stdout
  try {
    const result = await run(
      tools.ffprobe,
      ['-v', 'error', '-select_streams', 'v:0', '-show_streams', '-print_format', 'json', url],
      { timeout: PROBE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
    )
    stdout = result.stdout
  } catch {
    return null
  }

  let stream
  try {
    stream = JSON.parse(stdout)?.streams?.[0]
  } catch {
    return null
  }
  return stream ? describeStream(stream) : null
}

/** The boxes' answer wins: it carries the pose, which ffprobe does not report. */
function merge(boxes, stream) {
  if (!boxes) return stream
  if (!stream) return boxes
  return {
    projection: boxes.projection || stream.projection,
    stereo: boxes.stereo || stream.stereo,
    eye: boxes.eye || stream.eye,
    pose: boxes.pose || stream.pose,
  }
}

/**
 * Probe [url] for spherical metadata.
 *
 * Never throws: a malformed box tree, an unreachable stream, or a file with no
 * such metadata all answer `null`, because the caller only uses this to pick a
 * sensible default and the user can still switch the mode by hand.
 */
export async function probeSpherical(url) {
  if (!url) return null

  const [boxes, stream] = await Promise.all([
    readMoovBuffer(url)
      .then((buffer) => (buffer ? parseSphericalMetadata(buffer) : null))
      .catch(() => null),
    probeStream(url).catch(() => null),
  ])

  return merge(boxes, stream)
}
