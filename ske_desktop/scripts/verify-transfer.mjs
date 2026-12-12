/**
 * The transfer queue, end to end: running, resuming, and remembering.
 *
 * Usage:
 *   node scripts/verify-transfer.mjs
 *
 * Merged from `verify-upload.mjs`, `verify-resume.mjs` and
 * `verify-history.mjs`, which were three views of one object rather than three
 * subjects. A transfer is one thing in three states — it is running (upload:
 * the two-phase body-then-task handshake against a mock AList), it was
 * interrupted and has to continue across a restart (resume: the pending table,
 * adopting a task, and admitting when the task is gone), and it finished and
 * has to be remembered (history: the on-disk record, its row cap, and a corrupt
 * file on disk). Splitting them meant the mock server, the temp directory and
 * the fixture rows were copied three times and drifted; the suites still fail
 * with their own detail, but the scaffolding is shared and the three states sit
 * next to each other where the reader can see the whole lifecycle.
 *
 * The download direction lives in `verify-app.mjs` instead: it imports
 * `electron`, so it has to run under the Electron binary, and folding it in
 * would force this whole suite to need a window.
 *
 * What is not covered: `index.js` itself (it needs Electron). The wiring there
 * is just "load the file, skip rows without a task id, adopt the rest" — the
 * last two are exercised here explicitly.
 */
import { getEventListeners } from 'node:events'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { AListClient } from '../src/main/alist.js'
import { openDatabase } from '../src/main/db.js'
import { DownloadQueue } from '../src/main/downloads.js'
import { PendingUploads } from '../src/main/pending-uploads.js'
import { delay } from '../src/main/remote-client.js'
import { TransferHistory } from '../src/main/transfer-history.js'
import { UploadQueue } from '../src/main/uploads.js'
import { alistMock, suite } from './verify-lib.mjs'

const s = suite('transfer')

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// One top-level temp directory, with a subdirectory per section: the three
// suites used to each own a `corrupt.json` and a `payloads/`, and sharing one
// flat directory would have them deleting each other's fixtures.
const tmp = await s.tmpDir('transfer')
const uploadDir = path.join(tmp, 'upload')
const resumeDir = path.join(tmp, 'resume')
const historyDir = path.join(tmp, 'history')
for (const dir of [uploadDir, resumeDir, historyDir]) await fsp.mkdir(dir, { recursive: true })

/**
 * The mock lives in `verify-lib.mjs`. The three suites each had a copy and the
 * copies had drifted: only one could answer `fs/form`, only one could simulate
 * Nginx's 413, only one drained the body slowly enough for the client's own
 * byte counter to advance. One mock, every behaviour optional — a section turns
 * on what it needs and inherits the rest.
 */
const mocks = []
async function withMock(options) {
  const mock = alistMock(options)
  mocks.push(mock)
  return { ...mock, base: await mock.listen() }
}

try {
  // ═══ 上传 ═══
  // The body is counted by us and then the storage write is counted by the
  // server's task: two halves of one bar. What breaks without this: a bar that
  // jumps to 100% the moment the last byte leaves, and a progress callback that
  // reports the cloud half during the local half.
  const uploadPath = path.join(uploadDir, 'sample.ske')

  // Odd primes keep the bytes non-uniform: a truncated or reordered body shows
  // up as a mismatch rather than as an equally plausible run of zeros.
  const uploadPayload = Buffer.alloc(512 * 1024)
  for (let i = 0; i < uploadPayload.length; i += 1) uploadPayload[i] = (i * 7) % 251
  await fsp.writeFile(uploadPath, uploadPayload)

  // ── 1. Two-phase upload: body counted, then the server's task polled ──
  {
    const { server, state, base } = await withMock({})
    const client = new AListClient({ server: base, token: 'mock-token' })
    const reports = []
    const result = await client.upload('/电影/我的 视频.ske', uploadPath, {
      onProgress: (p) => reports.push(p),
    })

    s.check('走的是 PUT /api/fs/put', state.putMethod === 'PUT', state.putMethod)
    s.check('带上 As-Task', state.putHeaders?.['as-task'] === 'true', String(state.putHeaders?.['as-task']))
    s.check(
      'File-Path 是完整目标路径',
      decodeURI(String(state.putHeaders?.['file-path'])) === '/电影/我的 视频.ske',
      String(state.putHeaders?.['file-path']),
    )
    s.check(
      'Content-Length 等于容器大小',
      String(state.putHeaders?.['content-length']) === String(uploadPayload.length),
      String(state.putHeaders?.['content-length']),
    )
    s.check('正文逐字节一致', state.received.equals(uploadPayload), `${state.received.length} B`)

    const uploads = reports.filter((p) => p.phase === 'uploading')
    const sent = uploads.map((p) => p.sent)
    s.check('上传阶段报告了多个不同字节数', new Set(sent).size >= 2, `distinct=${new Set(sent).size}`)
    s.check('已发送字节单调递增', sent.every((v, i) => i === 0 || v >= sent[i - 1]))
    s.check('最终已发送 = 容器大小', sent.at(-1) === uploadPayload.length, String(sent.at(-1)))

    const storing = reports.filter((p) => p.phase === 'storing')
    s.check('进入了写入云端阶段', storing.length > 0)
    s.check('上传阶段不知道云端进度', uploads.every((p) => p.stored === null))
    const stored = storing.map((p) => p.stored).filter((v) => v !== null)
    s.check('云端进度单调递增', stored.every((v, i) => i === 0 || v >= stored[i - 1]), stored.join(','))
    s.check('云端进度最终写满', stored.at(-1) === uploadPayload.length, String(stored.at(-1)))
    s.check(
      '返回值两段都是满的',
      result?.sent === uploadPayload.length && result?.stored === uploadPayload.length,
    )

    await wait(120)
    s.check('完成的任务被删除', state.deletes.includes('t-1'), state.deletes.join(','))

    server.close()
  }

  // ── 2. Server ignores As-Task: synchronous write, no task to poll ──
  {
    const { server, state, base } = await withMock({ asTask: false })
    const client = new AListClient({ server: base, token: 'mock-token' })
    const reports = []
    await client.upload('/a.ske', uploadPath, { onProgress: (p) => reports.push(p) })

    s.check('同步写入不再轮询任务', state.polls === 0, `polls=${state.polls}`)
    s.check(
      '同步写入直接标记两段完成',
      reports.at(-1)?.sent === uploadPayload.length && reports.at(-1)?.stored === uploadPayload.length,
    )
    server.close()
  }

  // ── 3. Task endpoint missing: upload still succeeds, cloud number unknown ──
  {
    const { server, state, base } = await withMock({ taskApi: false })
    const client = new AListClient({ server: base, token: 'mock-token' })
    let failed = null
    let result = null
    try {
      result = await client.upload('/b.ske', uploadPath)
    } catch (err) {
      failed = err
    }
    s.check('读不到任务不报错', !failed, failed?.message)
    s.check('上传结果仍算成功', result?.sent === uploadPayload.length)
    s.check('确实尝试过任务接口', state.polls > 0, `polls=${state.polls}`)
    server.close()
  }

  // ── 4. Cancel while the cloud write is running ──
  {
    const { server, state, base } = await withMock({ progressSteps: [10, 20, 100] })
    const client = new AListClient({ server: base, token: 'mock-token' })
    const controller = new AbortController()
    let failed = null

    try {
      await client.upload('/c.ske', uploadPath, {
        signal: controller.signal,
        onProgress: (p) => {
          if (p.phase === 'storing' && p.stored !== null) controller.abort()
        },
      })
    } catch (err) {
      failed = err
    }

    s.check('取消后上传被中断', !!failed)
    await wait(120)
    s.check('取消传到了服务器任务', state.cancels.includes('t-1'), state.cancels.join(',') || 'none')
    server.close()
  }

  // ── 5. Server hangs up on As-Task: retry the same file without it ──
  {
    const { server, state, base } = await withMock({ resetWhen: 'task' })
    const client = new AListClient({ server: base, token: 'mock-token' })
    const reports = []
    const result = await client.upload('/e.ske', uploadPath, {
      onProgress: (p) => reports.push(p),
    })

    s.check('连接中断后没有直接失败', result?.sent === uploadPayload.length, JSON.stringify(result))
    s.check(
      '重试时不再带 As-Task',
      state.putHeaders?.['as-task'] === undefined,
      String(state.putHeaders?.['as-task']),
    )
    s.check('正文仍然是完整的', state.received.equals(uploadPayload), `${state.received.length} B`)
    s.check('降级到同步流式上传', client.uploadMode === 'stream', client.uploadMode)
    s.check('降级后计数从头开始', reports.some((p) => p.restart === true))
    server.close()
  }

  // ── 6. Proxy answers 413: fail once, with an explanation ──
  {
    const { server, state, base } = await withMock({ rejectStatus: 413 })
    const client = new AListClient({ server: base, token: 'mock-token' })
    let failed = null

    try {
      await client.upload('/big.ske', uploadPath, { onProgress: () => {} })
    } catch (err) {
      failed = err
    }

    s.check('413 会失败', !!failed)
    s.check('413 只传一次', state.attempts === 1, `attempts=${state.attempts}`)
    s.check('413 不降级重试', client.uploadMode === 'task', client.uploadMode)
    s.check('413 的提示说明是反代限制', /413/.test(failed?.message || ''), failed?.message)
    s.check('413 的提示带文件大小', /512\.0 KB|KB/.test(failed?.message || ''), failed?.message)
    s.check('413 的提示指出是谁拦的', /nginx/.test(failed?.message || ''), failed?.message)
    // A missing message key is returned verbatim, so a leaked `errors.` prefix
    // in user-facing text always means the table and the code disagree.
    s.check('错误信息里不漏 key', !/errors\./.test(failed?.message || ''), failed?.message)
    server.close()
  }

  // ── 7. Raw endpoint missing: fall back to the form upload, once ──
  {
    const { server, state, base } = await withMock({})
    // Replace the handler set with one that has no /api/fs/put at all.
    server.removeAllListeners('request')
    server.on('request', async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (url.pathname === '/api/fs/form') {
        state.formType = String(req.headers['content-type'] || '')
        for await (const chunk of req) state.formBody += chunk.length
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ code: 200, message: 'success', data: null }))
        return
      }
      res.writeHead(404)
      res.end()
    })

    const client = new AListClient({ server: base, token: 'mock-token' })
    const result = await client.upload('/d.ske', uploadPath, { onProgress: () => {} })

    s.check('退回表单上传成功', result?.stored === uploadPayload.length, JSON.stringify(result))
    s.check('表单是 multipart', state.formType.startsWith('multipart/form-data'), state.formType)
    s.check('表单带上了正文', state.formBody > uploadPayload.length, `${state.formBody} B`)
    s.check('记住了该服务器只认表单', client.uploadMode === 'form', client.uploadMode)
    server.close()
  }

  // ── 8. Queue snapshot: the exact fields the transfers page reads ──
  {
    const { server, base } = await withMock({ progressSteps: [0, 60, 100], respondDelayMs: 400 })
    const client = new AListClient({ server: base, token: 'mock-token' })
    const snapshots = []

    const queue = new UploadQueue({
      // Only what the queue actually asks of the cloud service.
      cloud: {
        uploadTarget: () => ({ client, dir: '/d', password: '', nameKey: null }),
      },
      onUpdate: (jobs) => snapshots.push({ ...jobs[0] }),
    })

    queue.add({
      sessionId: 's',
      path: '/',
      files: [{ path: uploadPath, name: 'sample.ske' }],
      encrypt: false,
    })

    for (let i = 0; i < 100; i += 1) {
      if (queue.snapshot()[0]?.status === 'done') break
      await wait(100)
    }

    const phases = new Set(snapshots.map((p) => p.phase))
    s.check('队列经过上传阶段', phases.has('uploading'), [...phases].join(','))
    s.check('队列经过写入云端阶段', phases.has('storing'), [...phases].join(','))

    const midway = snapshots.filter((p) => p.phase === 'storing' && p.storedBytes !== null)
    s.check('写入云端阶段带着云端字节数', midway.length > 0)
    s.check(
      '云端字节数不超过容器大小',
      midway.every((p) => p.storedBytes <= p.uploadBytes),
      midway.map((p) => p.storedBytes).join(','),
    )

    const last = queue.snapshot()[0]
    s.check('任务完成', last?.status === 'done', last?.status)
    s.check('容器大小已上报', last?.uploadBytes === uploadPayload.length, String(last?.uploadBytes))
    s.check(
      '两段计数最终相等',
      last?.sentBytes === uploadPayload.length && last?.storedBytes === uploadPayload.length,
      `${last?.sentBytes}/${last?.storedBytes}`,
    )
    server.close()
  }

  // ── 9. Waiting on a signal must not accumulate listeners ──
  {
    const controller = new AbortController()
    // The task poll loop wakes up on this one signal for the whole storage
    // write; one leftover listener per tick is what produced the
    // MaxListenersExceededWarning after eleven of them.
    for (let i = 0; i < 25; i += 1) await delay(1, controller.signal)
    const leaked = getEventListeners(controller.signal, 'abort').length
    s.check('等待结束不留下 abort 监听', leaked === 0, `listeners=${leaked}`)

    const pending = delay(1000, controller.signal)
    controller.abort()
    const aborted = await pending.then(() => null, (err) => err)
    s.check('取消会中断等待', aborted instanceof Error, String(aborted))
    const afterAbort = getEventListeners(controller.signal, 'abort').length
    s.check('中断后也没有残留监听', afterAbort === 0, `listeners=${afterAbort}`)
  }

  // ═══ 续传 ═══
  // An upload outliving the app: the row written while it is in flight, and the
  // path the next launch takes — log back in, claim the server's task id, and
  // either watch it finish or learn that it is already gone. What breaks
  // without this: a restart that silently forgets a half-uploaded file, and a
  // restart that claims success for a task the server no longer has.
  //
  // Every mock here passes `drainDelayMs: 0`. The resume section polls a task
  // on a tight budget, and the mock's per-chunk delay is real time competing
  // with it; the upload section above keeps the default because it asserts on
  // the intermediate byte counts that the delay produces.
  const resumePath = path.join(resumeDir, 'payload.ske')
  const resumePayload = Buffer.alloc(128 * 1024)
  for (let i = 0; i < resumePayload.length; i += 1) resumePayload[i] = (i * 11) % 251
  await fsp.writeFile(resumePath, resumePayload)

  /** What `index.js` builds around an upload target, minus the session lookup. */
  function queueFor({ client, pending, history, payloadDir = path.join(resumeDir, 'payloads') }) {
    return new UploadQueue({
      cloud: {
        uploadTarget: () => ({
          client,
          dir: '/d',
          password: '',
          nameKey: null,
          profileId: 'p1',
        }),
      },
      history,
      pending,
      tempDir: path.join(resumeDir, 'stage'),
      payloadDir,
    })
  }

  /** Stands in for OpenList: has the chunked endpoints and takes whole files. */
  function chunkClient() {
    const calls = []
    return {
      supportsMultipartUpload: true,
      calls,
      async upload(absPath, filePath, { onProgress } = {}) {
        const size = (await fsp.stat(filePath)).size
        onProgress?.({ sent: 0, stored: null, phase: 'uploading' })
        onProgress?.({ sent: size, stored: null, phase: 'uploading' })
        calls.push({ absPath, filePath, size })
      },
    }
  }

  function pendingEntry(overrides = {}) {
    return {
      id: 'job-1',
      profileId: 'p1',
      dir: '/电影',
      name: 'movie.mp4',
      encrypt: true,
      taskId: 't-restored',
      phase: 'storing',
      totalBytes: 2048,
      uploadBytes: 2100,
      sentBytes: 2100,
      startedAt: 1000,
      updatedAt: 2000,
      ...overrides,
    }
  }

  // ── 1. A live upload writes its task id, then clears the row ──
  {
    const { server, base } = await withMock({ progressSteps: [0, 100], drainDelayMs: 0 })
    const pending = new PendingUploads({ db: openDatabase(path.join(resumeDir, 'live.db')) })
    const history = new TransferHistory({ db: openDatabase(path.join(resumeDir, 'live-history.db')) })
    await pending.load()
    await history.load()

    const client = new AListClient({ server: base, token: 'mock-token' })
    const queue = queueFor({ client, pending, history })

    let sawTaskRow = false
    const originalUpsert = pending.upsert.bind(pending)
    pending.upsert = (entry) => {
      if (entry.taskId) sawTaskRow = true
      originalUpsert(entry)
    }

    queue.add({
      sessionId: 's1',
      path: '/',
      files: [{ path: resumePath, name: 'sample.ske' }],
      encrypt: false,
    })
    for (let i = 0; i < 60; i += 1) {
      if (queue.snapshot()[0]?.status === 'done') break
      await wait(100)
    }

    s.check('上传过程中记下了任务号', sawTaskRow)
    s.check(
      '结束的行已从待续表里移除',
      pending.entries().length === 0,
      `count=${pending.entries().length}`,
    )
    s.check('历史里有这条记录', history.recordsFor('upload').length === 1)
    server.close()
  }

  // ── 2. Restart: the task is still running, so the queue watches it finish ──
  {
    const { server, state, base } = await withMock({ progressSteps: [0, 40, 100], drainDelayMs: 0 })
    const pending = new PendingUploads({ db: openDatabase(path.join(resumeDir, 'resume.db')) })
    const history = new TransferHistory({ db: openDatabase(path.join(resumeDir, 'resume-history.db')) })
    await pending.load()
    await history.load()
    pending.upsert(pendingEntry())
    pending.flush()

    const reopened = new PendingUploads({ db: openDatabase(path.join(resumeDir, 'resume.db')) })
    await reopened.load()
    const entries = reopened.entries()
    s.check('重启后读得到待续记录', entries.length === 1 && entries[0].taskId === 't-restored')

    const client = new AListClient({ server: base, token: 'mock-token' })
    const queue = queueFor({ client, pending: reopened, history })

    const { job, signal } = queue.adopt(entries[0])
    s.check('接管的行立刻出现在队列里', queue.snapshot()[0]?.status === 'running')
    s.check('接管时还不知道云端进度', queue.snapshot()[0]?.storedBytes === null)

    const seen = []
    await client.waitForUploadTask(entries[0].taskId, {
      size: job.uploadBytes,
      signal,
      onProgress: (progress) => {
        if (Number.isFinite(progress?.stored)) {
          job.storedBytes = Math.min(job.uploadBytes, progress.stored)
          queue.touch()
          seen.push(job.storedBytes)
        }
      },
    })
    queue.finishRestored(job, 'done')

    s.check('轮询到了云端进度', seen.length >= 2 && seen.at(-1) === job.uploadBytes, seen.join(','))
    s.check('接管后状态是完成', queue.snapshot()[0]?.status === 'done')
    s.check('待续表已清空', reopened.entries().length === 0)
    s.check('历史里补上了这条', history.recordsFor('upload')[0]?.status === 'done')
    await wait(120)
    s.check('完成的任务被清掉', state.deletes.includes('t-restored'), state.deletes.join(','))
    server.close()
  }

  // ── 3. Restart: the task is gone — say so instead of claiming success ──
  {
    const { server, base } = await withMock({ knownTask: false, drainDelayMs: 0 })
    const pending = new PendingUploads({ db: openDatabase(path.join(resumeDir, 'gone.db')) })
    const history = new TransferHistory({ db: openDatabase(path.join(resumeDir, 'gone-history.db')) })
    await pending.load()
    await history.load()
    pending.upsert(pendingEntry({ id: 'job-2', taskId: 't-gone' }))

    const client = new AListClient({ server: base, token: 'mock-token' })
    const queue = queueFor({ client, pending, history })
    const { job, signal } = queue.adopt(pending.entries()[0])

    let failed = null
    try {
      await client.waitForUploadTask('t-gone', { size: job.uploadBytes, signal })
    } catch (err) {
      failed = err
    }
    queue.finishRestored(job, 'failed', failed?.message || '')

    s.check('任务消失算失败', !!failed)
    s.check('提示让用户去目录确认', /确认|check/i.test(failed?.message || ''), failed?.message)
    const record = history.recordsFor('upload')[0]
    s.check('历史里记成失败', record?.status === 'failed')
    s.check('待续表也清空了', pending.entries().length === 0)
    server.close()
  }

  // ── 4. A chunked upload keeps its container, so a restart has something to send ──
  {
    const bigPath = path.join(resumeDir, 'big.bin')
    await fsp.writeFile(bigPath, '')
    await fsp.truncate(bigPath, 32 * 1024 * 1024 + 1024)

    const pending = new PendingUploads({ db: openDatabase(path.join(resumeDir, 'chunk-live.db')) })
    const history = new TransferHistory({
      db: openDatabase(path.join(resumeDir, 'chunk-live-history.db')),
    })
    await pending.load()
    await history.load()

    const rows = []
    const originalUpsert = pending.upsert.bind(pending)
    pending.upsert = (entry) => {
      rows.push(entry)
      originalUpsert(entry)
    }

    const client = chunkClient()
    const queue = queueFor({ client, pending, history })
    queue.add({ sessionId: 's1', path: '/', files: [{ path: bigPath, name: 'big.bin' }], encrypt: false })
    for (let i = 0; i < 60; i += 1) {
      if (queue.snapshot()[0]?.status === 'done') break
      await wait(100)
    }

    const chunkRow = rows.find((row) => row.mode === 'chunk')
    s.check('分片上传会写 chunk 行', !!chunkRow, rows.map((row) => row.mode).join(','))
    s.check('chunk 行带远端名', chunkRow?.remoteName === 'big.bin', chunkRow?.remoteName)
    s.check(
      'chunk 行带保留载荷',
      /\.payload$/.test(chunkRow?.payloadPath || ''),
      chunkRow?.payloadPath,
    )
    s.check(
      '上传读的就是保留的那份载荷',
      client.calls[0]?.filePath === chunkRow?.payloadPath,
      client.calls[0]?.filePath,
    )
    s.check('结束后载荷被删掉', !(await fsp.stat(chunkRow.payloadPath).catch(() => null)))
    s.check('结束后待续行也清掉', pending.entries().length === 0)
  }

  // ── 5. Restart: the kept container is re-sent, the row closes out ──
  {
    const payloadDir = path.join(resumeDir, 'payloads')
    await fsp.mkdir(payloadDir, { recursive: true })
    const payloadPath = path.join(payloadDir, 'job-chunk.payload')
    const chunkBytes = Buffer.alloc(96 * 1024, 7)
    await fsp.writeFile(payloadPath, chunkBytes)

    const pending = new PendingUploads({ db: openDatabase(path.join(resumeDir, 'chunk-resume.db')) })
    const history = new TransferHistory({
      db: openDatabase(path.join(resumeDir, 'chunk-resume-history.db')),
    })
    await pending.load()
    await history.load()
    const entry = pendingEntry({
      id: 'job-chunk',
      mode: 'chunk',
      taskId: '',
      remoteName: 'movie.ske',
      payloadPath,
      uploadBytes: chunkBytes.length,
      totalBytes: chunkBytes.length,
      sentBytes: 0,
    })
    pending.upsert(entry)

    const client = chunkClient()
    const queue = queueFor({ client, pending, history, payloadDir })

    const { job, signal } = queue.adoptChunk(pending.entries()[0])
    s.check('接管的 chunk 行立刻出现在队列里', queue.snapshot()[0]?.status === 'running')
    s.check('接管时进度从零开始', queue.snapshot()[0]?.sentBytes === 0)

    await queue.resumeChunk(job, client, { signal })

    s.check(
      '沿用了原来的远端路径',
      client.calls[0]?.absPath === '/电影/movie.ske',
      client.calls[0]?.absPath,
    )
    s.check('发送的是保留下来的容器', client.calls[0]?.size === chunkBytes.length)
    s.check('续传完成后状态是完成', queue.snapshot()[0]?.status === 'done')
    s.check('完成后待续行被清掉', pending.entries().length === 0)
    s.check('完成后载荷被删掉', !(await fsp.stat(payloadPath).catch(() => null)))
    s.check('历史里补上了这条', history.recordsFor('upload')[0]?.status === 'done')
  }

  // ── 6. A chunk row whose container vanished is reported, not resumed ──
  {
    const pending = new PendingUploads({ db: openDatabase(path.join(resumeDir, 'chunk-gone.db')) })
    const history = new TransferHistory({ db: openDatabase(path.join(resumeDir, 'chunk-gone-history.db')) })
    await pending.load()
    await history.load()
    const entry = pendingEntry({
      id: 'job-missing',
      mode: 'chunk',
      taskId: '',
      remoteName: 'movie.ske',
      payloadPath: path.join(resumeDir, 'gone.payload'),
    })
    pending.upsert(entry)

    const queue = queueFor({ client: chunkClient(), pending, history })
    // `resumePendingUploads` checks the file and calls this instead of adopting.
    queue.failPending(entry, 'kept file is gone')

    const row = queue.snapshot()[0]
    s.check('载荷丢失算失败', row?.status === 'failed', row?.status)
    s.check('失败提示写清了原因', /gone/.test(row?.error || ''), row?.error)
    s.check('失败的行不再待续', pending.entries().length === 0)
    s.check('历史里记成失败', history.recordsFor('upload')[0]?.status === 'failed')
  }

  // ── 7. Containers no row points at are swept on launch ──
  {
    const payloadDir = path.join(resumeDir, 'sweep')
    await fsp.mkdir(payloadDir, { recursive: true })
    const keptPath = path.join(payloadDir, 'kept.payload')
    const orphanPath = path.join(payloadDir, 'orphan.payload')
    await fsp.writeFile(keptPath, 'kept')
    await fsp.writeFile(orphanPath, 'orphan')

    const pending = new PendingUploads({ db: openDatabase(path.join(resumeDir, 'sweep.db')) })
    await pending.load()
    pending.upsert(
      pendingEntry({
        id: 'kept',
        mode: 'chunk',
        taskId: '',
        payloadPath: keptPath,
      }),
    )

    const queue = queueFor({ client: chunkClient(), pending, history: null, payloadDir })
    const removed = await queue.sweepPayloads()

    s.check('只清掉没人指向的载荷', removed === 1, `removed=${removed}`)
    s.check('待续行指向的载荷还在', Boolean(await fsp.stat(keptPath).catch(() => null)))
    s.check('孤儿载荷被删除', !(await fsp.stat(orphanPath).catch(() => null)))
    s.check('待续行没被误删', pending.entries().length === 1)
  }

  // ── 8. A row with no task id is not recoverable ──
  {
    const pending = new PendingUploads({ db: openDatabase(path.join(resumeDir, 'notask.db')) })
    await pending.load()
    pending.upsert(pendingEntry({ id: 'job-3', taskId: '' }))
    pending.upsert(pendingEntry({ id: 'job-4', taskId: 't-ok' }))

    // The same filter `resumePendingUploads` applies.
    const recoverable = pending.entries().filter((entry) => entry.taskId)
    s.check('没有任务号的行被跳过', recoverable.length === 1 && recoverable[0].id === 'job-4')
  }

  // ── 9. File handling: replace, remove, reload, and a corrupt file ──
  {
    const file = path.join(resumeDir, 'file.db')
    const pending = new PendingUploads({ db: openDatabase(file) })
    await pending.load()

    pending.upsert(pendingEntry())
    pending.upsert(pendingEntry({ sentBytes: 10 }))
    s.check('同一任务只留一行', pending.entries().length === 1, `count=${pending.entries().length}`)
    s.check('保留的是最新状态', pending.entries()[0].sentBytes === 10)

    pending.flush()
    const reopened = new PendingUploads({ db: openDatabase(file) })
    await reopened.load()
    s.check('落盘后能读回', reopened.entries()[0]?.id === 'job-1')

    reopened.remove('job-1')
    reopened.flush()
    const afterRemove = new PendingUploads({ db: openDatabase(file) })
    await afterRemove.load()
    s.check('移除也会落盘', afterRemove.entries().length === 0)

    // Expected noise: `openDatabase` logs `[db] ... is damaged` and starts from
    // an empty file. That line is the behaviour under test, not a failure.
    const corrupt = path.join(resumeDir, 'corrupt.db')
    await fsp.writeFile(corrupt, 'nonsense')
    const broken = new PendingUploads({ db: openDatabase(corrupt) })
    await broken.load()
    s.check('损坏的文件不会拖垮启动', broken.entries().length === 0)
  }

  // ═══ 历史 ═══
  // What a finished transfer leaves behind: the record on disk, restored into
  // the queues on the next launch and cleared from the UI. What breaks without
  // this: a history that grows without bound, a record that resurrects itself
  // into the pending queue, and a corrupt file that takes the launch down.
  const historyFile = path.join(historyDir, 'transfers.db')

  function uploadRecord(overrides = {}) {
    return {
      kind: 'upload',
      id: 'u1',
      name: 'movie.mp4.ske',
      dir: '/电影',
      encrypt: true,
      status: 'done',
      phase: 'storing',
      totalBytes: 2048,
      uploadBytes: 2100,
      encryptRatio: 1,
      sentBytes: 2100,
      storedBytes: 2100,
      error: '',
      startedAt: 1000,
      finishedAt: 2000,
      ...overrides,
    }
  }

  function downloadRecord(overrides = {}) {
    return {
      kind: 'download',
      id: 'd1',
      name: 'movie.mp4',
      mode: 'cloud',
      sourcePath: '/电影/movie.mp4.ske',
      destDir: 'D:/downloads',
      outPath: 'D:/downloads/movie.mp4',
      status: 'done',
      totalBytes: 2048,
      doneBytes: 2048,
      error: '',
      startedAt: 1000,
      finishedAt: 3000,
      ...overrides,
    }
  }

  // ── 1. Write, reload, read back ──
  {
    const history = new TransferHistory({ db: openDatabase(historyFile) })
    await history.load()

    history.remember(uploadRecord())
    history.remember(downloadRecord())
    history.flush()
    s.check(
      '历史文件已写入',
      await fsp.stat(historyFile).then(
        () => true,
        () => false,
      ),
    )

    const reopened = new TransferHistory({ db: openDatabase(historyFile) })
    await reopened.load()
    s.check('上传记录能读回', reopened.recordsFor('upload').length === 1)
    s.check('下载记录能读回', reopened.recordsFor('download').length === 1)
    s.check(
      '读回的字段完整',
      reopened.recordsFor('upload')[0]?.storedBytes === 2100 &&
        reopened.recordsFor('download')[0]?.outPath === 'D:/downloads/movie.mp4',
    )
  }

  // ── 2. Only settled rows are kept ──
  {
    const history = new TransferHistory({ db: openDatabase(path.join(historyDir, 'settled.db')) })
    await history.load()
    history.remember(uploadRecord({ id: 'run', status: 'running' }))
    history.remember(uploadRecord({ id: 'queue', status: 'queued' }))
    s.check('未结束的任务不写入历史', history.records.length === 0, `count=${history.records.length}`)

    history.remember(uploadRecord({ id: 'fail', status: 'failed', error: 'boom' }))
    history.remember(uploadRecord({ id: 'stop', status: 'cancelled' }))
    s.check('失败与取消也算记录', history.records.length === 2, `count=${history.records.length}`)
  }

  // ── 3. Same id replaces instead of duplicating ──
  {
    const history = new TransferHistory({ db: openDatabase(path.join(historyDir, 'replace.db')) })
    await history.load()
    history.remember(uploadRecord())
    history.remember(uploadRecord({ status: 'failed', error: 'later' }))
    s.check('同一任务只保留一行', history.records.length === 1, `count=${history.records.length}`)
    s.check('保留的是最新状态', history.records[0]?.status === 'failed')
  }

  // ── 4. Row cap keeps the newest ──
  {
    const history = new TransferHistory({
      db: openDatabase(path.join(historyDir, 'limit.db')),
      limit: 3,
    })
    await history.load()
    for (let i = 0; i < 6; i += 1) {
      history.remember(uploadRecord({ id: `row${i}`, finishedAt: 1000 + i }))
    }
    s.check('超出上限会裁剪', history.records.length === 3, `count=${history.records.length}`)
    s.check(
      '保留最新三条',
      history.records.map((r) => r.id).join(',') === 'row5,row4,row3',
      history.records.map((r) => r.id).join(','),
    )
  }

  // ── 5. Corrupt file does not take the launch down ──
  {
    const corruptPath = path.join(historyDir, 'corrupt.db')
    await fsp.writeFile(corruptPath, '{ not json')
    const history = new TransferHistory({ db: openDatabase(corruptPath) })
    await history.load()
    s.check('损坏的文件被忽略', history.records.length === 0)
    // The backup is the whole point: a damaged file is moved aside, not dropped.
    const files = await fsp.readdir(historyDir)
    s.check(
      '损坏的文件留了备份',
      files.some((name) => name.startsWith('corrupt.db.corrupt-')),
      files.join(','),
    )
  }

  // ── 6. The queues restore rows and clear them from the file ──
  {
    const queuePath = path.join(historyDir, 'queue.db')
    const history = new TransferHistory({ db: openDatabase(queuePath) })
    await history.load()
    history.remember(uploadRecord())
    history.remember(downloadRecord())
    history.flush()

    const loaded = new TransferHistory({ db: openDatabase(queuePath) })
    await loaded.load()

    const uploads = new UploadQueue({ cloud: {}, history: loaded })
    const downloads = new DownloadQueue({ registry: {}, cloud: {}, localLibrary: {}, history: loaded })
    uploads.restore(loaded.recordsFor('upload'))
    downloads.restore(loaded.recordsFor('download'))

    const uploadRow = uploads.snapshot()[0]
    const downloadRow = downloads.snapshot()[0]
    s.check('上传队列恢复了历史行', uploadRow?.id === 'u1' && uploadRow?.status === 'done')
    s.check('恢复的上传行没有凭据', uploadRow?.target === undefined)
    s.check(
      '下载队列恢复了历史行',
      downloadRow?.id === 'd1' && downloadRow?.outPath === 'D:/downloads/movie.mp4',
    )

    uploads.clearFinished()
    s.check('清空界面同时清空内存', uploads.snapshot().length === 0)

    const afterUploadClear = new TransferHistory({ db: openDatabase(queuePath) })
    await afterUploadClear.load()
    s.check(
      '清空上传不会动下载记录',
      afterUploadClear.recordsFor('upload').length === 0 &&
        afterUploadClear.recordsFor('download').length === 1,
      afterUploadClear.records.map((r) => `${r.kind}:${r.id}`).join(','),
    )

    downloads.clearFinished()
    s.check('下载也能清空', downloads.snapshot().length === 0)

    const afterClear = new TransferHistory({ db: openDatabase(queuePath) })
    await afterClear.load()
    s.check('清空界面同时清空磁盘', afterClear.records.length === 0, `count=${afterClear.records.length}`)
  }

  // ── 7. Quitting seals the file ──
  {
    const stopPath = path.join(historyDir, 'stop.db')
    const history = new TransferHistory({ db: openDatabase(stopPath) })
    await history.load()

    // Recorded, but the debounced write has not run yet — exactly the window a
    // quit has to cover.
    history.remember(uploadRecord({ id: 'before-quit' }))
    history.stop()
    // Everything after is this quit cancelling the queues.
    history.remember(downloadRecord({ id: 'cancelled-by-quit', status: 'cancelled' }))

    const reopened = new TransferHistory({ db: openDatabase(stopPath) })
    await reopened.load()
    s.check(
      '退出前刚完成的记录已落盘',
      reopened.recordsFor('upload').some((record) => record.id === 'before-quit'),
      reopened.records.map((r) => r.id).join(','),
    )
    s.check(
      '退出时被取消的任务不进历史',
      reopened.recordsFor('download').length === 0,
      reopened.records.map((r) => r.id).join(','),
    )
  }

  // ── 8. One row at a time: the record alone, or the file with it ──
  {
    const rowPath = path.join(historyDir, 'row.db')
    const history = new TransferHistory({ db: openDatabase(rowPath) })
    await history.load()

    const downloaded = path.join(historyDir, 'downloaded.mp4')
    const keptFile = path.join(historyDir, 'kept.mp4')
    await fsp.writeFile(downloaded, 'payload')
    await fsp.writeFile(keptFile, 'payload')

    history.remember(uploadRecord({ id: 'u-keep', profileId: 'p1', remoteName: 'keep.ske' }))
    history.remember(
      uploadRecord({ id: 'u-del', profileId: 'p1', remoteName: 'gone.ske', finishedAt: 2100 }),
    )
    history.remember(downloadRecord({ id: 'd-del', outPath: downloaded }))
    history.remember(downloadRecord({ id: 'd-keep', outPath: keptFile, finishedAt: 4000 }))

    const uploads = new UploadQueue({ cloud: {}, history })
    const downloads = new DownloadQueue({
      registry: {},
      cloud: {},
      localLibrary: {},
      history,
    })
    uploads.restore(history.recordsFor('upload'))
    downloads.restore(history.recordsFor('download'))

    s.check(
      '上传行保留了云端文件名',
      uploads.snapshot().find((row) => row.id === 'u-del')?.remoteName === 'gone.ske',
    )

    // Record only: nothing on disk or in the cloud is touched.
    s.check('删记录返回成功', uploads.forget('u-del') === true)
    s.check('删掉的行从列表消失', uploads.snapshot().length === 1)
    s.check('历史里这一行也没了', history.recordsFor('upload').every((row) => row.id !== 'u-del'))
    s.check('另一行原样保留', history.recordsFor('upload').some((row) => row.id === 'u-keep'))

    // File too: only the row's own file goes.
    s.check('删下载文件返回成功', (await downloads.deleteFile('d-del')) === true)
    s.check(
      '本地文件被删掉',
      !(await fsp.stat(downloaded).then(
        () => true,
        () => false,
      )),
    )
    s.check(
      '别人的文件不动',
      await fsp.stat(keptFile).then(
        () => true,
        () => false,
      ),
    )
    s.check('对应的记录也删了', downloads.snapshot().every((row) => row.id !== 'd-del'))
    s.check('另一条下载记录还在', downloads.snapshot().some((row) => row.id === 'd-keep'))

    // Guards: an unknown id, and a row that has not settled.
    s.check('未知的行删不掉', uploads.forget('nope') === false)
    const liveUploads = new UploadQueue({ cloud: {}, history: null })
    // `restore` maps an unsettled row to `failed` on purpose; a live one only
    // exists inside a running queue, so it is planted here directly.
    liveUploads.jobs.set('live', { id: 'live', status: 'running' })
    s.check('未结束的行不能删记录', liveUploads.forget('live') === false)

    // A failed download has no file left to delete.
    const failedDownloads = new DownloadQueue({
      registry: {},
      cloud: {},
      localLibrary: {},
      history: null,
    })
    failedDownloads.restore([downloadRecord({ id: 'fail', status: 'failed', outPath: '', error: 'x' })])
    s.check('失败的下载没有可删文件', (await failedDownloads.deleteFile('fail')) === false)
    s.check('但记录仍然能删', failedDownloads.forget('fail') === true)
  }

  // ── 9. Restored rows are not re-queued ──
  {
    const uploads = new UploadQueue({ cloud: {}, history: null })
    uploads.restore([uploadRecord({ id: 'old', status: 'failed', error: 'gone' })])
    s.check('恢复的行不进入待办队列', uploads.pending.length === 0)
    s.check('恢复的行可以直接取消而不报错', uploads.cancel('old') === false)
  }
} finally {
  for (const mock of mocks) mock.server.close()
  await s.done()
}
