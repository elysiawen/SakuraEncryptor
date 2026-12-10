/**
 * Unit check for the picture-based stereo guess.
 *
 * The guess is what decides whether a frame with no metadata is read as one
 * panorama or as two eyes. Its failure mode is silent — a file simply opens at
 * the wrong angle — so the thresholds are pinned here: a stereo pair with a few
 * levels of parallax has to be recognised, an ordinary scene compared with
 * itself shifted must not be, and a dark frame has to answer "no idea" rather
 * than pick one at random.
 *
 *   node scripts/verify-stereo.mjs
 */
import assert from 'node:assert/strict'
import { guessLayoutFromPixels } from '../src/renderer/utils/stereo.js'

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

/** A frame of noise, so the "same scene" comparisons have something to bite. */
function noise(width, height, seed = 1) {
  let state = seed
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < width * height; i += 1) {
    state = (state * 1103515245 + 12345) & 0x7fffffff
    const value = 40 + (state % 180)
    data[i * 4] = value
    data[i * 4 + 1] = value
    data[i * 4 + 2] = value
    data[i * 4 + 3] = 255
  }
  return data
}

/** Copy [source] into the right half, adding a small per-pixel delta. */
function sideBySide(width, height, delta = 4) {
  const data = noise(width, height)
  const half = width / 2
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < half; x += 1) {
      const to = (y * width + x + half) * 4
      const from = (y * width + x) * 4
      data[to] = data[from] + delta
      data[to + 1] = data[from + 1] + delta
      data[to + 2] = data[from + 2] + delta
    }
  }
  return data
}

function topBottom(width, height, delta = 4) {
  const data = noise(width, height)
  const half = height / 2
  for (let y = 0; y < half; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const to = ((y + half) * width + x) * 4
      const from = (y * width + x) * 4
      data[to] = data[from] + delta
      data[to + 1] = data[from + 1] + delta
      data[to + 2] = data[from + 2] + delta
    }
  }
  return data
}

check('recognises a side-by-side pair with parallax', () => {
  assert.equal(guessLayoutFromPixels(sideBySide(96, 54, 4), 96, 54), 'sbs')
})

check('recognises a top-bottom pair', () => {
  assert.equal(guessLayoutFromPixels(topBottom(96, 54, 4), 96, 54), 'tb')
})

check('does not see a stereo pair in an ordinary scene', () => {
  assert.equal(guessLayoutFromPixels(noise(96, 54), 96, 54), '')
})

check('a flat frame answers no idea instead of guessing', () => {
  const flat = new Uint8ClampedArray(96 * 54 * 4).fill(12)
  for (let i = 3; i < flat.length; i += 4) flat[i] = 255
  assert.equal(guessLayoutFromPixels(flat, 96, 54), '')
})

check('a buffer that is too short answers no idea instead of reading past it', () => {
  assert.equal(guessLayoutFromPixels(new Uint8ClampedArray(16), 96, 54), '')
  assert.equal(guessLayoutFromPixels(null, 96, 54), '')
})

console.log(`\nstereo guess: ${checks - failures}/${checks} passed`)
process.exit(failures ? 1 : 0)
