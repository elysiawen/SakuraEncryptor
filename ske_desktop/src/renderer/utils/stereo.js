/**
 * Guessing a frame's stereo layout from the picture instead of from metadata.
 *
 * Plenty of VR180 recordings ship with no spherical metadata at all — no `sv3d`
 * box, no XMP — because they were stitched by a tool that never wrote any. The
 * only evidence left is the picture itself: the frame holds the same scene
 * twice, side by side (or top and bottom), and the two copies differ by the few
 * grey levels of the parallax between two lenses.
 *
 * Reading such a frame as one panorama is what makes a file "open at the wrong
 * angle": the seam between the eyes lands in the middle of the view, and the
 * half that should be behind the viewer is smeared around the whole sphere.
 *
 * The two tests are deliberately conservative. A black or nearly uniform frame
 * is "identical" under every comparison, so a measurement is only trusted when
 * the frame has some contrast; and a half-pair has to be clearly more alike than
 * the other axis before it is called.
 */

/** Below this mean difference, two halves are the same picture with parallax. */
const SAME = 12
/** Above this, they are plainly different parts of a scene. */
const DIFFERENT = 18
/** A frame flatter than this cannot tell the tests apart. */
const MIN_CONTRAST = 6

/**
 * Mean absolute difference between the frame and itself shifted by
 * (`shiftX`, `shiftY`) pixels, over the overlapping area, in grey levels.
 */
function shiftedDifference(data, width, height, shiftX, shiftY) {
  let sum = 0
  let samples = 0
  for (let y = 0; y + shiftY < height; y += 1) {
    for (let x = 0; x + shiftX < width; x += 1) {
      const a = (y * width + x) * 4
      const b = ((y + shiftY) * width + (x + shiftX)) * 4
      sum += Math.abs(data[a] - data[b])
      sum += Math.abs(data[a + 1] - data[b + 1])
      sum += Math.abs(data[a + 2] - data[b + 2])
      samples += 3
    }
  }
  return samples ? sum / samples : 0
}

/** Mean absolute deviation from the frame's own mean, in grey levels. */
function contrast(data) {
  let mean = 0
  const pixels = data.length / 4
  for (let i = 0; i < data.length; i += 4) mean += data[i] + data[i + 1] + data[i + 2]
  mean /= pixels * 3

  let spread = 0
  for (let i = 0; i < data.length; i += 4) {
    spread += Math.abs(data[i] - mean)
    spread += Math.abs(data[i + 1] - mean)
    spread += Math.abs(data[i + 2] - mean)
  }
  return spread / (pixels * 3)
}

/**
 * @param {Uint8ClampedArray|Uint8Array} data RGBA pixels, row major
 * @param {number} width
 * @param {number} height
 * @returns {'sbs'|'tb'|''} the layout, or '' when the picture does not say
 */
export function guessLayoutFromPixels(data, width, height) {
  if (!data || width < 8 || height < 8) return ''
  if (data.length < width * height * 4) return ''
  if (contrast(data) < MIN_CONTRAST) return ''

  const sideBySide = shiftedDifference(data, width, height, Math.floor(width / 2), 0)
  const topBottom = shiftedDifference(data, width, height, 0, Math.floor(height / 2))

  if (sideBySide < SAME && topBottom > DIFFERENT) return 'sbs'
  if (topBottom < SAME && sideBySide > DIFFERENT) return 'tb'
  return ''
}
