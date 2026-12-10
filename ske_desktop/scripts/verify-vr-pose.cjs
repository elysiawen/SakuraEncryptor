/**
 * Frame-orientation check for the 360° renderer.
 *
 * The renderer's orientation is a 3×3 matrix folded into one shader uniform, and
 * a sign error there is invisible in review but obvious on screen — a quarter
 * turn that goes the wrong way, a mirror on the wrong axis, or a roll that
 * rotates the poles instead of the horizon. None of that can be asserted from
 * the source, so this script runs the real shader.
 *
 * The subject is a synthetic equirectangular frame with four markers placed at
 * known longitudes and latitudes: N at +30° latitude, S at -30°, W at -30°
 * longitude, E at +30°. Each case sets a pose, renders, reads the canvas back,
 * and reports where each marker's pixels ended up. A marker's quadrant is the
 * assertion: rolling clockwise must carry N from the top to the right, a
 * horizontal mirror must swap E and W while leaving N at the top.
 *
 *   node_modules/electron/dist/electron.exe scripts/verify-vr-pose.cjs
 *
 * The rendered frames are also written as PNGs, because "where did the picture
 * go" is easier to see than to read.
 */
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const rootDir = path.resolve(__dirname, '..')

const outFlag = process.argv.indexOf('--out')
const outDir =
  outFlag > -1 && process.argv[outFlag + 1]
    ? path.resolve(process.argv[outFlag + 1])
    : path.join(rootDir, '.tmp', 'vr-pose')

// `--vr path/to/vr.js` points the harness at another revision of the renderer,
// which is how the drag assertions were checked against the yaw/pitch version
// they replace.
const vrFlag = process.argv.indexOf('--vr')
const vrPath =
  vrFlag > -1 && process.argv[vrFlag + 1]
    ? path.resolve(process.argv[vrFlag + 1])
    : path.join(rootDir, 'src', 'renderer', 'utils', 'vr.js')

const sandboxRoot = path.join(os.tmpdir(), `ske-vr-pose-${process.pid}`)
app.setPath('userData', sandboxRoot)
app.on('window-all-closed', () => {})

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const results = []
function check(label, condition, detail = '') {
  results.push({ label, ok: Boolean(condition), detail })
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`)
}

/** The page: the real renderer, over a frame whose orientation is known. */
function buildPage(rendererSource) {
  // `vr.js` is an ES module with a single export; inlining it keeps the harness
  // free of a bundler while still exercising the shipped code.
  const inlined = rendererSource.replace(
    'export function createVrRenderer',
    'function createVrRenderer',
  )

  return `<!doctype html>
<meta charset="utf-8">
<style>
  html, body { margin: 0; background: #000; }
  #out { display: block; width: 800px; height: 450px; }
</style>
<canvas id="out"></canvas>
<script>
window.__error = ''
window.addEventListener('error', (event) => {
  window.__error = String(event.message || event.error || 'error')
})
async function run() {
try {
const WIDTH = 1440
const HEIGHT = 720
const W = 800
const H = 450

// WebGL normally discards the colour buffer after compositing; this harness has
// to read it back, so every context asks to keep it.
const getContext = HTMLCanvasElement.prototype.getContext
HTMLCanvasElement.prototype.getContext = function (type, options) {
  if (type === 'webgl') {
    return getContext.call(this, type, Object.assign({}, options, { preserveDrawingBuffer: true }))
  }
  return getContext.call(this, type, options)
}

/** Equirectangular UV of a direction given as longitude/latitude in degrees. */
function markerUv(lonDeg, latDeg) {
  return [0.5 + lonDeg / 360, 0.5 - latDeg / 180]
}

const MARKERS = [
  { name: 'N', lon: 0, lat: 30, color: [255, 40, 40] },
  { name: 'S', lon: 0, lat: -30, color: [40, 90, 255] },
  { name: 'W', lon: -30, lat: 0, color: [40, 235, 90] },
  { name: 'E', lon: 30, lat: 0, color: [255, 225, 40] },
]

function drawFrame() {
  const frame = document.createElement('canvas')
  frame.width = WIDTH
  frame.height = HEIGHT
  const ctx = frame.getContext('2d')

  ctx.fillStyle = '#101014'
  ctx.fillRect(0, 0, WIDTH, HEIGHT)

  // Graticule, so the picture is readable as a panorama in the PNGs.
  ctx.strokeStyle = 'rgba(255,255,255,0.12)'
  ctx.lineWidth = 2
  for (let lon = -180; lon <= 180; lon += 30) {
    const x = ((lon + 180) / 360) * WIDTH
    ctx.beginPath()
    ctx.moveTo(x, 0)
    ctx.lineTo(x, HEIGHT)
    ctx.stroke()
  }
  for (let lat = -90; lat <= 90; lat += 30) {
    const y = ((90 - lat) / 180) * HEIGHT
    ctx.beginPath()
    ctx.moveTo(0, y)
    ctx.lineTo(WIDTH, y)
    ctx.stroke()
  }

  for (const marker of MARKERS) {
    const [u, v] = markerUv(marker.lon, marker.lat)
    const x = u * WIDTH
    const y = v * HEIGHT
    ctx.fillStyle = 'rgb(' + marker.color.join(',') + ')'
    ctx.beginPath()
    ctx.arc(x, y, 46, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = '#000'
    ctx.font = 'bold 42px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(marker.name, x, y)
  }
  return frame
}

${inlined}

const canvas = document.getElementById('out')
const frame = drawFrame()
const renderer = createVrRenderer(canvas)
renderer.attach(frame)

const readback = document.createElement('canvas')
readback.width = W
readback.height = H
const readCtx = readback.getContext('2d', { willReadFrequently: true })

/** Pixel centroid of the closest match to a marker colour, if there is one. */
function centroid(pixels, color) {
  let sx = 0
  let sy = 0
  let count = 0
  for (let y = 0; y < H; y += 2) {
    for (let x = 0; x < W; x += 2) {
      const index = (y * W + x) * 4
      const dr = pixels.data[index] - color[0]
      const dg = pixels.data[index + 1] - color[1]
      const db = pixels.data[index + 2] - color[2]
      if (dr * dr + dg * dg + db * db > 40 * 40) continue
      sx += x
      sy += y
      count += 1
    }
  }
  if (count < 30) return null
  return { x: sx / count / W, y: sy / count / H }
}

const nextFrame = () =>
  new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))

const CASES = [
  { name: 'base', pose: { rotation: 0 } },
  { name: 'rot90', pose: { rotation: 90 } },
  { name: 'rot180', pose: { rotation: 180 } },
  { name: 'rot270', pose: { rotation: 270 } },
  { name: 'mirrorH', pose: { rotation: 0, mirrorX: true } },
  { name: 'mirrorV', pose: { rotation: 0, mirrorY: true } },
  // A mirrored picture must still follow the pointer, not run away from it.
  { name: 'mirrorDragH', pose: { rotation: 0, mirrorX: true }, drags: [[160, 0]] },
  { name: 'mirrorDragV', pose: { rotation: 0, mirrorY: true }, drags: [[0, 160]] },
  // Dragging with the frame rotated: the picture still has to travel the way the
  // pointer went. A yaw/pitch pair fails this pair and passes the first six.
  { name: 'dragRolledH', pose: { rotation: 90 }, drags: [[160, 0]] },
  { name: 'dragRolledV', pose: { rotation: 90 }, drags: [[0, 160]] },
  { name: 'dragHalfH', pose: { rotation: 180 }, drags: [[160, 0]] },
  { name: 'dragHalfV', pose: { rotation: 180 }, drags: [[0, 160]] },
  { name: 'dragTurnH', pose: { rotation: 270 }, drags: [[160, 0]] },
  { name: 'dragTurnV', pose: { rotation: 270 }, drags: [[0, 160]] },
  // Same promise after the view has been turned a quarter of the way around;
  // this one is measured from the turned shot, so the second drag is the only
  // difference.
  { name: 'turned', pose: { rotation: 0 }, drags: [[200, 0]] },
  // A closed loop of drags has to land exactly where it started. Free rotations
  // composed on the camera's axes do not: each diagonal drag leaves a little
  // roll behind, which is the horizon creeping askew while the user pans.
  { name: 'loop', pose: { rotation: 0 }, drags: [[180, 120], [-180, -120]] },
  { name: 'square', pose: { rotation: 0 }, drags: [[200, 0], [0, 150], [-200, 0], [0, -150]] },
  { name: 'turnedV', pose: { rotation: 0 }, drags: [[200, 0], [0, 140]] },
]

const shots = []
for (const entry of CASES) {
  renderer.resetView()
  renderer.setPose(entry.pose)
  for (const drag of entry.drags || []) renderer.orbit(drag[0], drag[1])
  await nextFrame()
  await nextFrame()
  readCtx.clearRect(0, 0, W, H)
  readCtx.drawImage(canvas, 0, 0, W, H)
  const pixels = readCtx.getImageData(0, 0, W, H)
  const found = {}
  for (const marker of MARKERS) found[marker.name] = centroid(pixels, marker.color)
  shots.push({ name: entry.name, found, png: readback.toDataURL('image/png') })
}

window.__result = shots
} catch (error) {
  window.__error = String((error && error.stack) || error)
  }
}
run()
</script>
`
}

app.whenReady().then(async () => {
  fs.mkdirSync(outDir, { recursive: true })

  const rendererSource = fs.readFileSync(vrPath, 'utf8')
  const pagePath = path.join(outDir, 'harness.html')
  fs.writeFileSync(pagePath, buildPage(rendererSource), 'utf8')

  // `requestAnimationFrame` stalls in a hidden window, and the renderer draws on
  // rAF, so the window is shown but parked off-screen instead of hidden.
  const win = new BrowserWindow({
    show: true,
    x: -3200,
    y: -3200,
    width: 800,
    height: 450,
    useContentSize: true,
    skipTaskbar: true,
    frame: false,
    webPreferences: { offscreen: false, backgroundThrottling: false },
  })

  win.webContents.on('console-message', (_event, _level, message) => {
    console.log(`[page] ${message}`)
  })

  await win.loadFile(pagePath)

  let shots = null
  let pageError = ''
  for (let attempt = 0; attempt < 100 && !shots; attempt += 1) {
    shots = await win.webContents.executeJavaScript('window.__result || null')
    pageError = await win.webContents.executeJavaScript('window.__error || ""')
    if (pageError) break
    if (!shots) await wait(100)
  }

  if (!shots) {
    console.log(`FAIL  the harness page produced no frames${pageError ? `: ${pageError}` : ''}`)
    app.exit(1)
    return
  }

  for (const shot of shots) {
    const file = path.join(outDir, `${shot.name}.png`)
    fs.writeFileSync(file, Buffer.from(shot.png.split(',')[1], 'base64'))
    console.log(`      wrote ${path.relative(rootDir, file)}`)
  }

  /** Where a marker sits, as a coarse quadrant. */
  function side(shot, marker) {
    const hit = shot.found[marker]
    if (!hit) return 'missing'
    const horizontal = hit.x < 0.4 ? 'left' : hit.x > 0.6 ? 'right' : 'center'
    const vertical = hit.y < 0.4 ? 'up' : hit.y > 0.6 ? 'down' : 'middle'
    return `${vertical}-${horizontal}`
  }

  const byName = Object.fromEntries(shots.map((shot) => [shot.name, shot]))

  check(
    'markers are visible in the base view',
    ['N', 'S', 'W', 'E'].every((marker) => Boolean(byName.base.found[marker])),
    ['N', 'S', 'W', 'E'].map((marker) => `${marker}:${side(byName.base, marker)}`).join(' '),
  )

  check(
    'base view puts N up, S down, W left, E right',
    side(byName.base, 'N').startsWith('up') &&
      side(byName.base, 'S').startsWith('down') &&
      side(byName.base, 'W').endsWith('left') &&
      side(byName.base, 'E').endsWith('right'),
    `${side(byName.base, 'N')} ${side(byName.base, 'S')} ${side(byName.base, 'W')} ${side(byName.base, 'E')}`,
  )

  check(
    'a quarter turn carries the picture clockwise (N up -> N right)',
    side(byName.rot90, 'N').endsWith('right') && side(byName.rot90, 'E').startsWith('down'),
    `${side(byName.rot90, 'N')} / ${side(byName.rot90, 'E')}`,
  )

  check(
    'two quarter turns put N down',
    side(byName.rot180, 'N').startsWith('down') && side(byName.rot180, 'S').startsWith('up'),
    `${side(byName.rot180, 'N')} / ${side(byName.rot180, 'S')}`,
  )

  check(
    'three quarter turns carry N to the left',
    side(byName.rot270, 'N').endsWith('left') && side(byName.rot270, 'W').startsWith('down'),
    `${side(byName.rot270, 'N')} / ${side(byName.rot270, 'W')}`,
  )

  check(
    'a horizontal mirror swaps W and E but keeps N up',
    side(byName.mirrorH, 'W').endsWith('right') &&
      side(byName.mirrorH, 'E').endsWith('left') &&
      side(byName.mirrorH, 'N').startsWith('up'),
    `${side(byName.mirrorH, 'W')} ${side(byName.mirrorH, 'E')} ${side(byName.mirrorH, 'N')}`,
  )

  check(
    'a vertical mirror turns the picture upside down',
    side(byName.mirrorV, 'N').startsWith('down') &&
      side(byName.mirrorV, 'S').startsWith('up') &&
      side(byName.mirrorV, 'E').endsWith('right'),
    `${side(byName.mirrorV, 'N')} ${side(byName.mirrorV, 'S')} ${side(byName.mirrorV, 'E')}`,
  )

  /** Movement of a marker between two shots, in screen fractions. */
  function move(from, to, marker) {
    const a = byName[from].found[marker]
    const b = byName[to].found[marker]
    if (!a || !b) return null
    return { dx: b.x - a.x, dy: b.y - a.y }
  }

  /**
   * Every quarter turn is checked, because the compensation is a rotation of the
   * pointer delta by `-roll`: a sign error there passes at 0° and 180° and fails
   * at 90°, or the other way round.
   */
  const DRAGS = [
    { label: 'quarter turn', base: 'rot90', horizontal: 'dragRolledH', vertical: 'dragRolledV' },
    // N sits at the bottom of a half-turned picture, so the downward drag is
    // measured on S, which starts at the top and stays on screen.
    { label: 'half turn', base: 'rot180', horizontal: 'dragHalfH', vertical: 'dragHalfV', markerV: 'S' },
    { label: 'three quarter turn', base: 'rot270', horizontal: 'dragTurnH', vertical: 'dragTurnV' },
  ]

  for (const entry of DRAGS) {
    const h = move(entry.base, entry.horizontal, 'N')
    check(
      `${entry.label}: a horizontal drag carries the picture horizontally`,
      h && h.dx > 0.05 && Math.abs(h.dy) < 0.06,
      h ? `N dx=${h.dx.toFixed(3)} dy=${h.dy.toFixed(3)}` : 'N missing',
    )

    const markerV = entry.markerV || 'N'
    const v = move(entry.base, entry.vertical, markerV)
    check(
      `${entry.label}: a vertical drag carries the picture vertically`,
      v && v.dy > 0.05 && Math.abs(v.dx) < 0.06,
      v ? `${markerV} dx=${v.dx.toFixed(3)} dy=${v.dy.toFixed(3)}` : `${markerV} missing`,
    )
  }

  const mirrorH = move('mirrorH', 'mirrorDragH', 'N')
  check(
    'a mirrored picture still follows a horizontal drag',
    mirrorH && mirrorH.dx > 0.05 && Math.abs(mirrorH.dy) < 0.06,
    mirrorH ? `N dx=${mirrorH.dx.toFixed(3)} dy=${mirrorH.dy.toFixed(3)}` : 'N missing',
  )

  // N starts at the bottom once the picture is flipped, so S is the one that
  // stays on screen for a downward drag.
  const mirrorV = move('mirrorV', 'mirrorDragV', 'S')
  check(
    'a vertically mirrored picture still follows a vertical drag',
    mirrorV && mirrorV.dy > 0.05 && Math.abs(mirrorV.dx) < 0.06,
    mirrorV ? `S dx=${mirrorV.dx.toFixed(3)} dy=${mirrorV.dy.toFixed(3)}` : 'S missing',
  )

  const turnedV = move('turned', 'turnedV', 'N')
  check(
    'after turning the view, a vertical drag still goes down',
    turnedV && turnedV.dy > 0.05 && Math.abs(turnedV.dx) < 0.06,
    turnedV ? `N dx=${turnedV.dx.toFixed(3)} dy=${turnedV.dy.toFixed(3)}` : 'N missing',
  )

  /** How far a marker moved between two shots. */
  function drift(name) {
    const a = byName.base.found.N
    const b = byName[name].found.N
    if (!a || !b) return null
    return Math.hypot(b.x - a.x, b.y - a.y)
  }

  const loop = drift('loop')
  check(
    'a drag and the drag back leave the picture where it started',
    loop !== null && loop < 0.02,
    loop === null ? 'N missing' : `N moved ${(loop * 100).toFixed(1)}% of the width`,
  )

  const square = drift('square')
  check(
    'dragging a closed square leaves the picture where it started',
    square !== null && square < 0.02,
    square === null ? 'N missing' : `N moved ${(square * 100).toFixed(1)}% of the width`,
  )

  // Two markers on the same latitude must stay level with each other: a camera
  // that picked up roll on the way round leaves one of them climbing and the
  // other sinking, even though the drag-out-drag-back path ended in place.
  const west = byName.loop.found.W
  const east = byName.loop.found.E
  const lean = west && east ? Math.abs(west.y - east.y) : null
  check(
    'dragging around does not tilt the horizon',
    lean !== null && lean < 0.04,
    lean === null ? 'marker missing' : `W and E differ by ${(lean * 100).toFixed(1)}% of the height`,
  )

  const failures = results.filter((entry) => !entry.ok)
  console.log(`\nvr pose: ${results.length - failures.length}/${results.length} passed`)
  app.exit(failures.length ? 1 : 0)
})
