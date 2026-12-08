/**
 * Cross-checks the static seek judgement against measured player behaviour.
 *
 *   node scripts/verify-seek-judgement.cjs
 *
 * `probe-seek.cjs` measures what Chromium really does over a throttled Range
 * endpoint. This script builds the same fixture set, runs both the measurement
 * and `inspectVideo()` on each file, and asserts that the judgement agrees with
 * the behaviour.
 *
 * This is the test that was missing when the check judged seekability from the
 * `moov` atom: it looked right on paper and was wrong in both directions on
 * real files. Any future change to the seek rule has to keep this green.
 */
const { app, BrowserWindow } = require('electron')
const http = require('node:http')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const { pathToFileURL } = require('node:url')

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

async function resolveFfmpeg() {
  const root = path.resolve(__dirname, '..')
  for (const name of ['ffmpeg.exe', 'ffmpeg']) {
    const candidate = path.join(root, 'node_modules', 'ffmpeg-static', name)
    try {
      await fsp.access(candidate)
      return candidate
    } catch {
      /* next */
    }
  }
  return 'ffmpeg'
}

function startServer(files, { bytesPerSecond = 2 * 1024 * 1024 } = {}) {
  const log = new Map()
  const server = http.createServer(async (req, res) => {
    const name = decodeURIComponent((req.url || '/').slice(1).split('?')[0])
    const filePath = files[name]
    if (!filePath) {
      res.writeHead(404)
      res.end()
      return
    }
    let size
    try {
      size = (await fsp.stat(filePath)).size
    } catch {
      res.writeHead(404)
      res.end()
      return
    }
    const rec = log.get(name) || { bytes: 0 }
    log.set(name, rec)

    let start = 0
    let end = size - 1
    let code = 200
    const header = req.headers.range
    if (header) {
      const match = /bytes=(\d*)-(\d*)/.exec(header)
      if (match) {
        start = match[1] ? Number.parseInt(match[1], 10) : 0
        end = match[2] ? Number.parseInt(match[2], 10) : size - 1
        code = 206
      }
    }
    if (start >= size) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` })
      res.end()
      return
    }
    end = Math.min(end, size - 1)
    const length = end - start + 1
    const headers = {
      'Content-Type': 'video/mp4',
      'Content-Length': length,
      'Accept-Ranges': 'bytes',
    }
    if (code === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`
    res.writeHead(code, headers)
    if (req.method === 'HEAD') {
      res.end()
      return
    }

    const stream = fs.createReadStream(filePath, { start, end, highWaterMark: 64 * 1024 })
    let closed = false
    res.on('close', () => {
      closed = true
      stream.destroy()
    })
    const started = Date.now()
    let paced = 0
    try {
      for await (const chunk of stream) {
        if (closed) break
        paced += chunk.length
        const due = started + (paced / bytesPerSecond) * 1000
        const wait = due - Date.now()
        if (wait > 0) await new Promise((done) => setTimeout(done, wait))
        if (closed) break
        const ok = res.write(chunk)
        rec.bytes += chunk.length
        if (!ok) {
          await new Promise((done) => {
            const finish = () => {
              res.off('drain', finish)
              res.off('close', finish)
              done()
            }
            res.once('drain', finish)
            res.once('close', finish)
          })
        }
      }
    } catch {
      /* client went away */
    }
    if (!closed) {
      try {
        res.end()
      } catch {
        /* gone */
      }
    }
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        log,
        close: () => new Promise((done) => server.close(done)),
      })
    })
  })
}

const RENDERER_TEST = `
/**
 * Measure both things that matter, separately.
 *
 *   firstFrameMs — time from load to the first decodable frame. This is what
 *                  faststart is supposed to affect.
 *   seekMs       — time to land a seek at 80%. This is what the GOP affects.
 *
 * Measuring them apart is the whole point: conflating the two is what made the
 * original check judge seekability from the moov atom.
 */
async function measure(url) {
  const video = document.createElement('video')
  video.src = url
  video.muted = true
  video.preload = 'auto'
  document.body.appendChild(video)

  const timed = (setup, ms, label) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(label + ' timeout')), ms)
      setup(() => { clearTimeout(timer); resolve() }, (m) => { clearTimeout(timer); reject(new Error(m)) })
    })

  const out = { metadataMs: 0, firstFrameMs: 0, seekMs: 0, ok: false, error: '', duration: 0, target: 0, landed: 0 }
  const t0 = performance.now()

  try {
    await timed((done, fail) => {
      video.onloadedmetadata = done
      video.onerror = () => fail('load')
    }, 30000, 'metadata')
    out.metadataMs = performance.now() - t0
    out.duration = video.duration
  } catch (err) {
    out.error = err.message
    return out
  }

  // First frame: readyState >= 2 (HAVE_CURRENT_DATA) means a frame is decoded.
  try {
    await timed((done) => {
      const finish = () => done()
      video.onloadeddata = finish
      if (video.readyState >= 2) finish()
    }, 30000, 'firstframe')
    out.firstFrameMs = performance.now() - t0
  } catch (err) {
    out.error = err.message
    return out
  }

  const target = Math.max(0, video.duration * 0.8)
  out.target = target
  const t1 = performance.now()
  try {
    await timed((done, fail) => {
      video.onseeked = done
      video.onerror = () => fail('seek')
      video.currentTime = target
    }, 30000, 'seek')
    out.seekMs = performance.now() - t1
    out.landed = video.currentTime
    out.ok = Math.abs(video.currentTime - target) < 1.5
  } catch (err) {
    out.seekMs = performance.now() - t1
    out.error = err.message
  }

  video.remove()
  return out
}
`

app.whenReady().then(async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ske-seekjudge-'))
  const ffmpeg = await resolveFfmpeg()

  // Same source, different keyframe intervals and layouts.
  const src = [
    '-f', 'lavfi', '-i', 'testsrc=size=480x270:rate=30:duration=8',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=8',
  ]
  const quality = ['-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '4M', '-c:a', 'aac']

  const specs = [
    // name, ffmpeg args, expected judgement reason ('' = streamable)
    ['dense.mp4', ['-g', '30', '-movflags', '+faststart'], ''],            // 1 s GOP
    ['sparse.mp4', ['-g', '300', '-movflags', '+faststart'], 'keyframes'], // 8 s GOP
    // No faststart must NOT be flagged: measured cost is nil (54 ms start).
    ['nofaststart-dense.mp4', ['-g', '30'], ''],
    ['nofaststart-sparse.mp4', ['-g', '300'], 'keyframes'],
  ]

  const files = {}
  console.log('生成素材…')
  for (const [name, extra] of specs) {
    const out = path.join(tmp, name)
    await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      ...src, ...quality, ...extra, out])
    files[name] = out
  }

  // Load the ES module the app uses, so this tests the real judgement.
  const moduleUrl = pathToFileURL(path.resolve(__dirname, '..', 'src', 'main', 'streamability.js')).href
  const { inspectVideo } = await import(moduleUrl)

  const server = await startServer(files)
  const win = new BrowserWindow({
    show: false,
    webPreferences: { backgroundThrottling: false, sandbox: false },
  })
  await win.loadURL('data:text/html,<html><body></body></html>')
  await win.webContents.executeJavaScript(RENDERER_TEST)

  console.log('')
  console.log(
    '文件'.padEnd(24) + '判定'.padEnd(20) +
    '起播'.padStart(8) + 'seek'.padStart(8) + 'seek传输'.padStart(10) + '  一致',
  )
  console.log('-'.repeat(86))

  const rows = []

  for (const [name, , expectedReason] of specs) {
    const filePath = files[name]
    const size = (await fsp.stat(filePath)).size

    const verdict = await inspectVideo(filePath)

    // Register the log record before reading it: `rec` is created lazily on the
    // first request, so reading `rec.bytes` up front always saw `undefined` and
    // every ratio came out as 0%.
    server.log.set(name, server.log.get(name) || { bytes: 0 })
    const bytesBefore = server.log.get(name).bytes
    const url = `http://127.0.0.1:${server.port}/${encodeURIComponent(name)}`
    const result = await win.webContents.executeJavaScript(`measure(${JSON.stringify(url)})`)
    const sent = server.log.get(name).bytes - bytesBefore
    const ratio = size ? sent / size : 0

    // Behaviour, judged the way a user experiences it: a seek that lands quickly
    // is a seek that works. Byte share is reported alongside but is not the
    // criterion — Chromium's readahead makes it noisy at these file sizes.
    const behaviourSaysSeekable = result.ok && result.seekMs < 250
    const judgementSaysSeekable = verdict.streamable === true
    const agree = behaviourSaysSeekable === judgementSaysSeekable

    const label = verdict.streamable ? 'ok' : `${verdict.severity}/${verdict.reason}`
    console.log(
      name.padEnd(24) +
      label.padEnd(20) +
      `${result.firstFrameMs.toFixed(0)}ms`.padStart(8) +
      (result.ok ? `${result.seekMs.toFixed(0)}ms` : 'FAIL').padStart(8) +
      `${(ratio * 100).toFixed(0)}%`.padStart(10) +
      '  ' + (agree ? 'yes' : 'NO'),
    )

    rows.push({ name, verdict, result, ratio, size })

    check(`${name} 判定与实测一致`, agree,
      `judgement=${label} gop=${verdict.gopSec?.toFixed(2)}s seekRatio=${(ratio * 100).toFixed(0)}%`)
    check(`  ${name} 的理由符合预期`, (verdict.reason || '') === expectedReason,
      `期望 ${expectedReason || '(可流式)'}，实际 ${verdict.reason || '(可流式)'}`)
  }

  // The core regression: moov position alone must not decide seekability.
  const dense = await inspectVideo(files['dense.mp4'])
  const sparse = await inspectVideo(files['sparse.mp4'])
  check('同为 faststart，密集关键帧判可拖', dense.streamable === true,
    `gop=${dense.gopSec?.toFixed(2)}`)
  check('同为 faststart，稀疏关键帧判不可拖', sparse.streamable === false,
    `gop=${sparse.gopSec?.toFixed(2)} reason=${sparse.reason}`)
  check('  两者的 moov 位置相同（都是 true）',
    dense.faststart === true && sparse.faststart === true,
    `${dense.faststart}/${sparse.faststart}`)
  check('  两者靠关键帧间隔区分',
    dense.gopSec > 0 && sparse.gopSec > dense.gopSec,
    `${dense.gopSec?.toFixed(2)}s vs ${sparse.gopSec?.toFixed(2)}s`)

  await server.close()
  win.destroy()
  await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {})

  console.log('')
  if (failures) {
    console.error(`${checks - failures}/${checks} 项通过, ${failures} 项失败`)
    app.exit(1)
    return
  }
  console.log(`${checks}/${checks} 项通过`)
  app.exit(0)
})
