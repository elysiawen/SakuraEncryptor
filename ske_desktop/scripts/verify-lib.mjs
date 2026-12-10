/**
 * Shared scaffolding for the `verify-*` scripts.
 *
 * Every one of them had grown its own copy of the same three things — a `check`
 * counter, a temp directory with the same cleanup dance, and a search for the
 * Python reference interpreter — which is why 27 scripts came to about 5300
 * lines. None of that duplication was testing anything.
 *
 * This module holds only the parts that were identical. What stays in each
 * script is the part that is specific to it: its fixtures and its assertions.
 *
 *   import { suite } from './verify-lib.mjs'
 *   const s = suite('transcode')
 *   s.check('something', condition, 'detail shown on failure')
 *   await s.done()
 *
 * `suite()` returns an object whose `done()` prints the summary and sets the
 * exit code, so a script never has to remember to do either.
 */
import { execFileSync } from 'node:child_process'
import fsp from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** The repository root, one level above `ske_desktop`. */
export const REPO = path.resolve(HERE, '..', '..')

/** The desktop app root, for imports and relative fixtures. */
export const ROOT = path.resolve(HERE, '..')

/**
 * A test suite: a counter, a temp directory, and a summary.
 *
 * Failures are collected rather than thrown so one bad assertion does not hide
 * the rest — a script that stops at the first failure is a script you have to
 * run once per bug.
 */
export function suite(name) {
  const state = {
    name,
    checks: 0,
    failures: 0,
    notes: [],
    tmp: null,
    cleaned: false,
  }

  const api = {
    /**
     * Record one assertion.
     *
     * @param label what is being checked, shown as-is
     * @param condition truthy means pass
     * @param detail shown only on failure, so a passing run stays readable
     */
    check(label, condition, detail = '') {
      state.checks += 1
      if (condition) {
        console.log(`  ok   ${label}`)
        return true
      }
      state.failures += 1
      console.error(`  FAIL ${label}${detail ? `\n       ${detail}` : ''}`)
      return false
    },

    /** A check that is informational: printed, never fails the run. */
    note(text) {
      state.notes.push(text)
      console.log(`  note ${text}`)
    },

    /** Throw if `condition` is falsy, for cases where continuing is pointless. */
    require(label, condition, detail = '') {
      if (!api.check(label, condition, detail)) {
        throw new Error(`required check failed: ${label}`)
      }
    },

    /** A fresh temp directory, removed by [done]. */
    async tmpDir(prefix = name) {
      state.tmp ??= await fsp.mkdtemp(path.join(os.tmpdir(), `ske-${prefix}-`))
      return state.tmp
    },

    /**
     * The Python interpreter that has the project importable, or null.
     *
     * Null is not a failure: several scripts degrade to checking one
     * implementation instead of two, and say so with [note]. A cross-check that
     * cannot run must not pretend to have passed.
     */
    python() {
      const candidates = [
        path.join(REPO, '.venv', 'Scripts', 'python.exe'),
        path.join(REPO, '.venv', 'bin', 'python'),
        'python3',
        'python',
      ]
      for (const candidate of candidates) {
        try {
          execFileSync(candidate, ['-c', 'import ske_cli.crypto'], {
            cwd: REPO,
            stdio: 'ignore',
          })
          return candidate
        } catch {
          // try the next one
        }
      }
      return null
    },

    /** Print the summary, clean up, and exit. */
    async done() {
      if (state.tmp && !state.cleaned) {
        state.cleaned = true
        await fsp.rm(state.tmp, { recursive: true, force: true }).catch(() => {})
      }
      console.log('')
      if (state.failures) {
        console.error(
          `${state.checks - state.failures}/${state.checks} 项通过, ${state.failures} 项失败`,
        )
        process.exit(1)
      }
      console.log(`${state.checks}/${state.checks} 项通过`)
      process.exit(0)
    },
  }

  return api
}

/**
 * Run `fn` and report whether it threw.
 *
 * Used for the "this must fail loudly" checks, which are otherwise three lines
 * of try/catch each. Returns the thrown error, or null.
 */
export async function threw(fn) {
  try {
    await fn()
    return null
  } catch (error) {
    return error
  }
}

/** SHA-256 of a file, as hex. */
export async function sha256(file) {
  const { createHash } = await import('node:crypto')
  return createHash('sha256').update(await fsp.readFile(file)).digest('hex')
}

/**
 * A mock AList server, for the upload queue.
 *
 * The three transfer suites each had their own copy of this, and the copies had
 * drifted: only one of them could answer `fs/form`, only one could simulate
 * Nginx's 413, and only one drained the body slowly enough for the client's own
 * byte counter to advance. This is the union, with everything optional, so a
 * suite turns on the behaviour it needs and inherits the rest.
 *
 * The shape it speaks is what the real server does:
 *
 *   PUT  /api/fs/put              with `As-Task: true` the write becomes a task
 *                                 and the answer carries its id; without it the
 *                                 write is synchronous and the answer is `null`
 *   POST /api/fs/form             multipart upload, used when PUT is refused
 *   GET  /api/task/upload/info    the task's `progress`, which is the number the
 *                                 desktop bar shows as its second half
 *   POST /api/task/upload/delete  task cleanup
 *   POST /api/task/upload/cancel  cancellation
 *
 * No mock can prove what a real server does with a real driver, but this pins
 * down what we send, what we read back, and how the two halves are reported.
 *
 * @param options.progressSteps poll-by-poll progress; an empty list means the
 *   task never appears, which is what a restart finds when the server restarted
 *   too
 * @param options.knownTask false makes `info` answer with an empty list
 * @param options.asTask whether `fs/put` honours the `As-Task` header
 * @param options.taskApi false makes `info` 404, as an older server would
 * @param options.rejectStatus answer `fs/put` with this status and an HTML body,
 *   then drop the connection — what Nginx does past `client_max_body_size`
 * @param options.resetWhen `'put'` or `'task'` to hang up mid-body, which the
 *   client sees as `read ECONNRESET`
 * @param options.respondDelayMs delay before answering `fs/put`
 * @param options.drainDelayMs pause per body chunk while reading `fs/put`. This
 *   is what makes the client's own byte counter advance in steps rather than
 *   jumping to the full size; it defaults to a small value because the upload
 *   suite asserts on those intermediate numbers. Suites that only care about the
 *   task handshake pass `0`, since the delay is real time and competes with
 *   their own polling budget.
 * @param options.resetAfterBytes when set with [options.resetWhen], hang up only
 *   after this many body bytes have arrived
 */
export function alistMock(options = {}) {
  const {
    progressSteps = [0, 100],
    knownTask = true,
    asTask = true,
    taskApi = true,
    rejectStatus = 0,
    resetWhen = null,
    respondDelayMs = 0,
    drainDelayMs = 2,
    resetAfterBytes = 0,
  } = options

  const state = {
    polls: 0,
    deletes: [],
    cancels: [],
    resets: 0,
    attempts: 0,
    received: Buffer.alloc(0),
    putHeaders: null,
    putMethod: '',
    formType: '',
    formBody: 0,
  }

  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const json = (data, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ code: status, message: status === 200 ? 'success' : 'nope', data }))
    }

    if (url.pathname === '/api/fs/put') {
      state.putMethod = req.method
      state.putHeaders = { ...req.headers }
      state.attempts += 1

      if (rejectStatus) {
        // Answer, never read the rest, then drop the connection. The answer is
        // HTML, so the client cannot parse a code out of it.
        res.writeHead(rejectStatus, {
          'Content-Type': 'text/html',
          Server: 'nginx/1.24.0',
        })
        res.end(`<html><head><title>${rejectStatus} Request Entity Too Large</title></head></html>`)
        setTimeout(() => req.destroy(), 10)
        return
      }

      if (resetWhen === 'put' || (resetWhen === 'task' && req.headers['as-task'] === 'true')) {
        if (resetAfterBytes > 0) {
          let seen = 0
          for await (const chunk of req) {
            seen += chunk.length
            if (seen >= resetAfterBytes) break
          }
        }
        state.resets += 1
        req.destroy()
        return
      }

      // Drain slowly: that backpressure is what makes the client's own byte
      // counter advance instead of jumping to the full size in one tick. A suite
      // that only cares about the task handshake turns it off, because the delay
      // is real time and it competes with that suite's own polling budget.
      const chunks = []
      for await (const chunk of req) {
        chunks.push(chunk)
        if (drainDelayMs) await wait(drainDelayMs)
      }
      state.received = Buffer.concat(chunks)
      if (respondDelayMs) await wait(respondDelayMs)
      // A task only exists when it was asked for; without the header the write
      // is synchronous and the answer means "already in the storage backend".
      const wantsTask = asTask && req.headers['as-task'] === 'true'
      json(wantsTask ? { task: { id: 't-1', state: 'running', progress: 0, end_time: null } } : null)
      return
    }

    if (url.pathname === '/api/fs/form') {
      state.formType = String(req.headers['content-type'] || '')
      for await (const chunk of req) state.formBody += chunk.length
      json(null)
      return
    }

    if (url.pathname === '/api/task/upload/info') {
      req.resume()
      state.polls += 1
      if (!taskApi) {
        res.writeHead(404)
        res.end()
        return
      }
      if (!knownTask) {
        json([])
        return
      }
      const progress = progressSteps[Math.min(state.polls - 1, progressSteps.length - 1)]
      const done = progress >= 100
      json([
        {
          id: url.searchParams.get('tid'),
          state: done ? 'succeeded' : 'running',
          progress,
          end_time: done ? '2026-01-01T00:00:00Z' : null,
          error: '',
        },
      ])
      return
    }

    if (url.pathname === '/api/task/upload/delete') {
      req.resume()
      state.deletes.push(url.searchParams.get('tid'))
      json(null)
      return
    }

    if (url.pathname === '/api/task/upload/cancel') {
      req.resume()
      state.cancels.push(url.searchParams.get('tid'))
      json(null)
      return
    }

    res.writeHead(404)
    res.end()
  })

  return {
    server,
    state,
    /** Listen on an ephemeral port and return the base URL. */
    async listen() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      return `http://127.0.0.1:${server.address().port}`
    },
  }
}
