/**
 * Asks this machine's Chromium what it can actually decode.
 *
 *   npx electron scripts/probe-codecs.cjs
 *
 * `canPlayType` and `MediaSource.isTypeSupported` are the ground truth for the
 * `<video>` element the clients play through — a hand-written codec table can
 * only ever be a guess about which build of Chromium is installed, and which
 * hardware decoders it found.
 *
 * Prints a matrix so the static fallback in `streamability.js` can be corrected
 * against reality instead of against assumptions.
 */
const { app, BrowserWindow } = require('electron')

const CASES = [
  // container, codec string
  ['video/mp4', 'avc1.42E01E,mp4a.40.2', 'MP4 / H.264 Baseline + AAC-LC'],
  ['video/mp4', 'avc1.640028,mp4a.40.2', 'MP4 / H.264 High + AAC-LC'],
  ['video/mp4', 'hvc1.1.6.L93.B0,mp4a.40.2', 'MP4 / HEVC (hvc1) + AAC'],
  ['video/mp4', 'hev1.1.6.L93.B0,mp4a.40.2', 'MP4 / HEVC (hev1) + AAC'],
  ['video/mp4', 'av01.0.04M.08,mp4a.40.2', 'MP4 / AV1 + AAC'],
  ['video/mp4', 'vp09.00.10.08,mp4a.40.2', 'MP4 / VP9 + AAC'],
  ['video/mp4', 'avc1.640028,ac-3', 'MP4 / H.264 + AC-3'],
  ['video/mp4', 'avc1.640028,ec-3', 'MP4 / H.264 + E-AC-3'],
  ['video/mp4', 'avc1.640028,opus', 'MP4 / H.264 + Opus'],
  ['video/mp4', 'mp4v.20.9,mp4a.40.2', 'MP4 / MPEG-4 Part 2'],
  ['video/mp4', 'mp2v.421,mp4a.40.2', 'MP4 / MPEG-2'],
  ['video/webm', 'vp8,vorbis', 'WebM / VP8 + Vorbis'],
  ['video/webm', 'vp9,opus', 'WebM / VP9 + Opus'],
  ['video/webm', 'vp09.00.10.08,opus', 'WebM / VP9 (full) + Opus'],
  ['video/webm', 'av01.0.04M.08,opus', 'WebM / AV1 + Opus'],
  ['video/x-matroska', 'avc1.640028,mp4a.40.2', 'MKV / H.264 + AAC'],
  ['video/x-matroska', 'vp9,opus', 'MKV / VP9 + Opus'],
  ['video/mp2t', 'avc1.640028,mp4a.40.2', 'TS / H.264 + AAC'],
  ['video/ogg', 'theora,vorbis', 'OGG / Theora + Vorbis'],
  ['video/x-msvideo', 'avc1.640028,mp4a.40.2', 'AVI / H.264 + AAC'],
  ['video/quicktime', 'avc1.640028,mp4a.40.2', 'MOV / H.264 + AAC'],
]

const MSE_CASES = [
  ['video/mp4; codecs="avc1.640028"', 'MSE MP4 H.264'],
  ['video/mp4; codecs="hvc1.1.6.L93.B0"', 'MSE MP4 HEVC'],
  ['video/mp4; codecs="av01.0.04M.08"', 'MSE MP4 AV1'],
  ['video/mp4; codecs="vp09.00.10.08"', 'MSE MP4 VP9'],
  ['video/webm; codecs="vp9"', 'MSE WebM VP9'],
  ['video/webm; codecs="vp8"', 'MSE WebM VP8'],
  ['video/webm; codecs="av01.0.04M.08"', 'MSE WebM AV1'],
  ['audio/mp4; codecs="mp4a.40.2"', 'MSE MP4 AAC'],
  ['audio/mp4; codecs="ac-3"', 'MSE MP4 AC-3'],
  ['audio/mp4; codecs="opus"', 'MSE MP4 Opus'],
  ['audio/webm; codecs="opus"', 'MSE WebM Opus'],
]

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    webPreferences: { offscreen: true, sandbox: false },
  })
  await win.loadURL('data:text/html,<html><body></body></html>')

  const result = await win.webContents.executeJavaScript(`(() => {
    const video = document.createElement('video')
    const canPlay = ${JSON.stringify(CASES)}.map(([mime, codecs, label]) => {
      const type = codecs ? mime + '; codecs="' + codecs + '"' : mime
      return { label, type, verdict: video.canPlayType(type) }
    })
    const mse = typeof MediaSource !== 'undefined'
      ? ${JSON.stringify(MSE_CASES)}.map(([type, label]) => ({
          label, type, verdict: MediaSource.isTypeSupported(type) ? 'probably' : '',
        }))
      : []
    return {
      userAgent: navigator.userAgent,
      chromeVersion: (navigator.userAgent.match(/Chrome\\/([\\d.]+)/) || [])[1] || '',
      canPlay, mse,
      hasMediaSource: typeof MediaSource !== 'undefined',
    }
  })()`)

  console.log('UA:', result.userAgent)
  console.log('Chrome:', result.chromeVersion)
  console.log('')
  console.log('=== video.canPlayType ===')
  for (const row of result.canPlay) {
    const mark = row.verdict === 'probably' ? 'YES ' : row.verdict === 'maybe' ? 'MAYBE' : 'NO  '
    console.log(`${mark}  ${row.label.padEnd(34)} ${row.type}`)
  }
  console.log('')
  console.log('=== MediaSource.isTypeSupported ===')
  for (const row of result.mse) {
    const mark = row.verdict ? 'YES ' : 'NO  '
    console.log(`${mark}  ${row.label.padEnd(24)} ${row.type}`)
  }

  win.destroy()
  app.quit()
})

