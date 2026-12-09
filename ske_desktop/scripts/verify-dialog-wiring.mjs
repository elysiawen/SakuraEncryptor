/**
 * The transcode switch must actually change the row.
 *
 * It was wired straight to `window.ske.jobs.setStreamAction(id, action, path)`
 * while the preload exposes `(payload)` — every click passed `undefined` as the
 * id, the handler threw inside IPC, and nothing came back. The control looked
 * dead. This drives the same main-process call and checks the state changed.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.slice(1)), '..')

let pass = 0
let fail = 0

function check(label, ok, detail = '') {
  if (ok) {
    pass += 1
    console.log(`  ok   ${label}`)
  } else {
    fail += 1
    console.log(`  FAIL ${label}${detail ? `  (${detail})` : ''}`)
  }
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let err = ''
    child.stderr.on('data', (d) => { err += d })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, err }))
  })
}

/** An AC-3 track: audio Chromium refuses, so the probe flags the file. */
async function makeAc3(file) {
  const res = await run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=10:duration=1',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'ac3', file,
  ])
  if (res.code !== 0) throw new Error(res.err)
}

const tmp = await mkdtemp(path.join(tmpdir(), 'ske-dlg-'))

try {
  const src = path.join(tmp, 'broken.mp4')
  await makeAc3(src)
  const dest = path.join(tmp, 'out')
  await mkdir(dest, { recursive: true })

  const { JobQueue } = await import(pathToFileURL(path.join(ROOT, 'src', 'main', 'jobs.js')).href)
  const queue = new JobQueue({ maxConcurrent: 1, onUpdate: () => {} })

  console.log('— 转码开关的调用链 —')
  const job = queue.add({
    srcPath: src,
    destDir: dest,
    password: 'pw12345678',
    nameKey: Buffer.alloc(32, 7),
    thumbnails: false,
    streamCheck: true,
  })

  for (let i = 0; i < 200; i += 1) {
    const row = queue.snapshot().find((j) => j.id === job.id)
    if (row && ['ready', 'blocked'].includes(row.status)) break
    await new Promise((r) => setTimeout(r, 50))
  }

  const staged = queue.snapshot().find((j) => j.id === job.id)
  check('扫描后标记为 blocked', staged.status === 'blocked', staged.status)
  check('有问题文件', staged.streamIssues?.length === 1, String(staged.streamIssues?.length))

  const filePath = staged.streamIssues[0].path

  // The switch reads this to decide whether it is on.
  check('未选择时默认照常', staged.streamActions?.[filePath] === undefined)

  const after = queue.setStreamAction(job.id, 'transcode', filePath)
  const row = after.find((j) => j.id === job.id)
  check(
    '打开开关后行内可见',
    row.streamActions?.[filePath] === 'transcode',
    JSON.stringify(row.streamActions),
  )
  check('计数为 1', row.transcodeCount === 1, String(row.transcodeCount))

  const back = queue.setStreamAction(job.id, 'encrypt', filePath)
  const row2 = back.find((j) => j.id === job.id)
  check('关掉开关后可见', row2.streamActions?.[filePath] === 'encrypt', JSON.stringify(row2.streamActions))
  check('计数归零', row2.transcodeCount === 0, String(row2.transcodeCount))

  // The bulk buttons send no filePath, meaning every flagged file.
  const bulk = queue.setStreamAction(job.id, 'transcode')
  const row3 = bulk.find((j) => j.id === job.id)
  check('批量打开覆盖全部', row3.streamActions?.[filePath] === 'transcode', JSON.stringify(row3.streamActions))
} finally {
  await rm(tmp, { recursive: true, force: true })
}

console.log('')
console.log(fail ? `${pass}/${pass + fail} 项通过, ${fail} 项失败` : `${pass}/${pass + fail} 项通过`)
if (fail) process.exitCode = 1
