/**
 * Unit check for the spherical-metadata parser.
 *
 * `parseSphericalMetadata` is the part of the 360° path that cannot be eyeballed:
 * a byte offset wrong by four reads a plausible number out of the wrong field,
 * and the viewer then opens at a wrong-but-not-obviously-wrong angle. The parser
 * is pure, so it is checked against hand-built box trees here instead of against
 * a real recording.
 *
 *   node scripts/verify-spherical.mjs
 */
import assert from 'node:assert/strict'
import { parseSphericalMetadata } from '../src/main/spherical.js'

let checks = 0
let failures = 0

function check(label, fn) {
  checks += 1
  try {
    fn()
    console.log(`PASS  ${label}`)
  } catch (error) {
    failures += 1
    console.log(`FAIL  ${label}\n      ${error.message.split('\n')[0]}`)
  }
}

/** An ISO-BMFF box: big-endian size, four-character type, payload. */
function box(type, payload = Buffer.alloc(0)) {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(8 + payload.length, 0)
  head.write(type, 4, 'latin1')
  return Buffer.concat([head, payload])
}

/** A FullBox: the same, with a version and three flag bytes first. */
function fullBox(type, payload = Buffer.alloc(0)) {
  const prefix = Buffer.alloc(4)
  return box(type, Buffer.concat([prefix, payload]))
}

/** 16.16 fixed point degrees, as `prhd` stores them. */
function degrees(value) {
  const payload = Buffer.alloc(4)
  payload.writeInt32BE(Math.round(value * 65536), 0)
  return payload
}

function xmp(xml) {
  return box('uuid', Buffer.from(xml, 'latin1'))
}

// --- ISO-BMFF / Spherical Video V2 -----------------------------------------

function v2Movie({ stereoMode = 2, yaw = 45.5, pitch = -10, roll = 90 } = {}) {
  const prhd = fullBox('prhd', Buffer.concat([degrees(yaw), degrees(pitch), degrees(roll)]))
  const equi = fullBox('equi', Buffer.alloc(16))
  const proj = box('proj', Buffer.concat([prhd, equi]))
  const sv3d = box('sv3d', Buffer.concat([fullBox('svhd', Buffer.from('stitcher', 'latin1')), proj]))
  const st3d = Buffer.concat([Buffer.alloc(4), Buffer.from([stereoMode])])
  const udta = box('udta', Buffer.concat([box('st3d', st3d), sv3d]))
  return box('moov', box('trak', udta))
}

check('reads a V2 equirect panorama with a pose', () => {
  const info = parseSphericalMetadata(v2Movie())
  assert.equal(info.projection, 'equirect')
  assert.equal(info.stereo, 'sbs')
  assert.equal(info.source, 'boxes')
  assert.ok(Math.abs(info.pose.yaw - 45.5) < 0.01, `yaw ${info.pose.yaw}`)
  assert.ok(Math.abs(info.pose.pitch + 10) < 0.01, `pitch ${info.pose.pitch}`)
  assert.ok(Math.abs(info.pose.roll - 90) < 0.01, `roll ${info.pose.roll}`)
})

check('maps the top-bottom stereo mode', () => {
  const info = parseSphericalMetadata(v2Movie({ stereoMode: 1 }))
  assert.equal(info.stereo, 'tb')
})

check('a right-eye-first layout is side by side, right eye shown', () => {
  const info = parseSphericalMetadata(v2Movie({ stereoMode: 3 }))
  assert.equal(info.stereo, 'sbs')
  assert.equal(info.eye, 'right')
})

check('reads a cubemap projection', () => {
  const proj = box('proj', fullBox('cbmp', Buffer.alloc(4)))
  const moov = box('moov', box('trak', box('udta', box('sv3d', proj))))
  assert.equal(parseSphericalMetadata(moov).projection, 'cubemap')
})

// --- XMP / Spherical Video V1 ----------------------------------------------

check('reads a V1 XMP blob', () => {
  const xml = `<rdf:Description>
    <Spherical:ProjectionType>equirectangular</Spherical:ProjectionType>
    <Spherical:StereoMode>top-bottom</Spherical:StereoMode>
    <Spherical:InitialViewHeadingDegrees>30</Spherical:InitialViewHeadingDegrees>
    <Spherical:InitialViewPitchDegrees>-5</Spherical:InitialViewPitchDegrees>
  </rdf:Description>`
  const info = parseSphericalMetadata(box('moov', box('udta', xmp(xml))))
  assert.equal(info.projection, 'equirect')
  assert.equal(info.stereo, 'tb')
  assert.equal(info.source, 'xmp')
  assert.equal(info.pose.yaw, 30)
  assert.equal(info.pose.pitch, -5)
})

check('reads V1 fields written as attributes', () => {
  const xml = `<rdf:Description Spherical:StereoMode="side-by-side"
    Spherical:InitialViewHeadingDegrees="120"/>`
  const info = parseSphericalMetadata(box('moov', box('udta', xmp(xml))))
  assert.equal(info.stereo, 'sbs')
  assert.equal(info.pose.yaw, 120)
})

// --- Nothing there ---------------------------------------------------------

check('a plain movie with no spherical boxes answers null', () => {
  const moov = box('moov', box('trak', box('mdia', fullBox('mdhd', Buffer.alloc(16)))))
  assert.equal(parseSphericalMetadata(moov), null)
})

check('junk and empty buffers answer null instead of throwing', () => {
  assert.equal(parseSphericalMetadata(Buffer.alloc(0)), null)
  assert.equal(parseSphericalMetadata(Buffer.from('not a movie at all')), null)
  assert.equal(parseSphericalMetadata(null), null)
})

check('a box that claims to be larger than the buffer is not read past its end', () => {
  const truncated = Buffer.from([0x00, 0x00, 0x10, 0x00, 0x6d, 0x6f, 0x6f, 0x76])
  assert.equal(parseSphericalMetadata(truncated), null)
})

console.log(`\nspherical metadata: ${checks - failures}/${checks} passed`)
process.exit(failures ? 1 : 0)
