/**
 * Runs every verification script and reports one summary.
 *
 *   node scripts/verify-all.mjs            # everything that runs on plain node
 *   node scripts/verify-all.mjs --electron # also the ones needing a window
 *   node scripts/verify-all.mjs --filter stream
 *
 * Why this exists: the individual scripts are each worth keeping — they cover
 * different subsystems and fail with their own detail — but remembering 14 of
 * them is not, and a suite nobody runs is a suite that rots. This gives one
 * command and one exit code.
 *
 * The list has shrunk over time without losing coverage: suites that tested one
 * feature from several heights were merged, because four files for one byte
 * layout meant four places to update when the layout moved. See the comments
 * on `container-format`, `cover` and `transcode` for what came from where.
 *
 * Electron scripts are opt-in because they open a window and take noticeably
 * longer; the fast set is the one worth running on every change.
 */
import { spawn } from 'node:child_process'
import fsp from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

/**
 * Every verification script, with how to launch it.
 *
 * `runner`:
 *   `node`     — plain node, self-contained fixtures
 *   `electron` — needs a BrowserWindow, so the Electron binary launches it
 *   `manual`   — needs a `.ske` file and password on the command line; kept for
 *                debugging a specific container, not part of the suite
 *
 * `flags` are passed to the runtime before the script. Only the transfer suite
 * needs any: it opens a real database through `node:sqlite`, which is behind
 * `--experimental-sqlite` on Node 22 (Electron's own Node has it on already).
 *
 * Electron and manual suites are opt-in: the first group opens windows and the
 * second cannot run unattended at all, so neither belongs in the fast set that
 * is worth running on every change.
 */
const SUITES = [
  // One suite per subsystem, not one per symptom. The list used to have 27
  // entries; several were views of the same machinery from different heights,
  // and four files for one byte layout meant four places to update whenever the
  // layout moved. Merging them kept every assertion and removed the need to
  // remember which of the four to run after a given change.
  //
  // A suite is named after the thing it tests, so `--filter` finds it:
  //   crypto    the container bytes, name cipher, tags, TOTP
  //   encrypt   batch jobs, covers, and the streaming path
  //   transcode the judge, the plan, the transcoder, the queue wiring
  //   transfer  upload, resume, history
  //   downloads decrypt from the workbench: probing, walking, covers, staging
  //   app       the Electron main process: shell, stage, music, downloads
  { name: 'crypto', script: 'verify-crypto.mjs', runner: 'node' },
  { name: 'encrypt', script: 'verify-encrypt.mjs', runner: 'node' },
  { name: 'transcode', script: 'verify-transcode.mjs', runner: 'node' },
  { name: 'transfer', script: 'verify-transfer.mjs', runner: 'node', flags: ['--experimental-sqlite'] },
  { name: 'downloads', script: 'verify-downloads.mjs', runner: 'node' },
  { name: 'i18n', script: 'i18n-audit.mjs', runner: 'node' },
  { name: 'app', script: 'verify-app.mjs', runner: 'electron' },
  { name: 'seek-judgement', script: 'verify-seek-judgement.cjs', runner: 'electron' },
  // Needs a container you already encrypted, so it cannot run unattended.
  { name: 'container', script: 'verify-container.mjs', runner: 'manual' },
]

const args = process.argv.slice(2)
const withElectron = args.includes('--electron')
const filterIndex = args.indexOf('--filter')
const filter = filterIndex === -1 ? '' : (args[filterIndex + 1] || '')

/** Absolute path to the Electron binary, without `npx` (which re-adds env). */
async function electronBinary() {
  const { createRequire } = await import('node:module')
  const require = createRequire(import.meta.url)
  const entry = require('electron')
  return typeof entry === 'string' ? entry : null
}

/**
 * Run one script and return its outcome.
 *
 * `ELECTRON_RUN_AS_NODE` is stripped from the child environment: if it is set in
 * the parent shell, Electron starts as plain node and every script that touches
 * `app` dies with "Cannot read properties of undefined (reading 'whenReady')".
 * Clearing it here means the suite works regardless of what the shell has.
 */
function runOne(suite, electronPath) {
  const isElectron = suite.runner === 'electron'
  const command = isElectron ? electronPath : process.execPath
  if (!command) return Promise.resolve({ suite, skipped: 'no electron binary' })

  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE

  return new Promise((resolve) => {
    const child = spawn(command, [...(suite.flags || []), path.join(here, suite.script)], {
      cwd: path.join(here, '..'),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (chunk) => { out += chunk })
    child.stderr.on('data', (chunk) => { out += chunk })
    child.on('error', (err) => resolve({ suite, code: -1, out: String(err) }))
    child.on('close', (code) => resolve({ suite, code, out }))
  })
}

/** Pull the "N/N 项通过" line, or the last non-empty line as a fallback. */
function tailLine(out) {
  const lines = out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const summary = [...lines].reverse().find((line) => /项通过|passed|ok$/i.test(line))
  return summary || lines[lines.length - 1] || '(no output)'
}

const selected = SUITES.filter((suite) => {
  if (!filter) return true
  return suite.name.includes(filter) || suite.script.includes(filter)
}).filter((suite) => {
  if (suite.runner === 'manual') return Boolean(filter)
  return withElectron || suite.runner === 'node'
})

if (!selected.length) {
  console.error('nothing matched')
  process.exit(2)
}

const electronPath = selected.some((s) => s.runner === 'electron')
  ? await electronBinary()
  : null

console.log(`running ${selected.length} suite(s)${withElectron ? ' (including Electron)' : ''}`)
console.log('')

const started = Date.now()
const results = []
// Sequential: several suites spawn ffmpeg and bind ports, and running them in
// parallel makes the timing-sensitive ones flaky for no real gain.
for (const suite of selected) {
  const label = suite.name.padEnd(18)
  const t0 = Date.now()
  const result = await runOne(suite, electronPath)
  const ms = Date.now() - t0
  results.push(result)

  if (result.skipped) {
    console.log(`  skip ${label} ${result.skipped}`)
  } else if (result.code === 0) {
    console.log(`  ok   ${label} ${tailLine(result.out)}  (${ms}ms)`)
  } else {
    console.log(`  FAIL ${label} ${tailLine(result.out)}  (${ms}ms)`)
    // Show the failing lines, not the whole log: the summary above says which
    // suite broke, and this says what broke inside it.
    const fails = result.out
      .split(/\r?\n/)
      .filter((line) => /FAIL|Error|error:|Traceback|not ok/.test(line))
      .slice(0, 8)
    for (const line of fails) console.log(`         ${line.trim()}`)
  }
}

const failed = results.filter((r) => !r.skipped && r.code !== 0)
const elapsed = ((Date.now() - started) / 1000).toFixed(1)

console.log('')
if (failed.length) {
  console.error(`${results.length - failed.length}/${results.length} 个套件通过，${failed.length} 个失败（${elapsed}s）`)
  console.error(`失败: ${failed.map((r) => r.suite.name).join(', ')}`)
  process.exit(1)
}
console.log(`${results.length}/${results.length} 个套件通过（${elapsed}s）`)

// Files left behind by an interrupted run are a leak, not a fixture.
try {
  const entries = await fsp.readdir(path.join(here, '..'))
  const stray = entries.filter((name) => name.startsWith('.verify-'))
  if (stray.length) console.log(`注意: 残留临时文件 ${stray.join(', ')}`)
} catch { /* nothing to check */ }
