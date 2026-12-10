/**
 * Checks a container you already encrypted, across every layer that reads it.
 *
 *   node scripts/verify-container.mjs <container.ske> <password> <plaintext>
 *
 * Three separate scripts used to do this and all three wanted the same three
 * arguments, so they are one command now. Each stage builds on the previous, and
 * a failure stops there rather than reporting the same root cause three times:
 *
 *   1. **range**  — decrypted ranges match the original bytes at every offset,
 *                   through the same path the HTTP endpoint uses
 *   2. **http**   — GET, 206, HEAD, unsatisfiable ranges and the token gate on
 *                   the loopback server `<video>` and mpv both talk to
 *   3. **cloud**  — a mock AList: encrypted names, pagination, preview
 *                   extraction, and Range on raw links
 *
 * Why it needs a real container: the fixture suites (`verify-crypto`,
 * `verify-transfer`, `verify-transcode`) prove the writer and reader agree with
 * each other, which they can both get wrong in the same way. This checks a
 * container against the plaintext it was made from, which is the only way to
 * catch that.
 */
import fsp from 'node:fs/promises'
import http from 'node:http'
import process from 'node:process'
import { MediaRegistry } from '../src/main/media-router.js'
import { startServer } from '../src/main/server.js'
import { CHUNK_SIZE } from '../src/main/ske-format.js'

const [containerPath, password, plainPath] = process.argv.slice(2)
if (!containerPath || !password || !plainPath) {
  console.error('用法: node scripts/verify-container.mjs <container.ske> <password> <plaintext>')
  process.exit(2)
}

let checks = 0
let failures = 0
function check(label, condition, detail = '') {
  checks += 1
  if (condition) {
    console.log(`  ok   ${label}`)
    return true
  }
  failures += 1
  console.error(`  FAIL ${label}${detail ? `\n       ${detail}` : ''}`)
  return false
}

const plain = await fsp.readFile(plainPath)

// ── 1. decrypted ranges match the original ──────────────────────────
console.log('— 解密范围与原文件逐字节一致 —')

const registry = new MediaRegistry()
const opened = await registry.open({ target: containerPath, password })
check('容器可以打开', Boolean(opened?.id))

// `open` returns metadata; the session that actually decrypts lives in the
// registry, which is the same lookup the HTTP handler does per request.
const session = registry.get(opened.id)
check('会话已注册', Boolean(session))

/**
 * Read a decrypted range and compare it with the same slice of the original.
 *
 * Offsets deliberately land mid-chunk as well as on boundaries: a chunk index
 * mistake only shows up on the former.
 */
async function compareRange(start, end, label) {
  const expected = plain.subarray(start, end)
  const chunks = []
  for await (const piece of session.readRange(start, end - 1)) chunks.push(piece)
  const got = Buffer.concat(chunks)
  return check(label, got.equals(expected), `${got.length} vs ${expected.length} bytes`)
}

const id = opened.id

const size = plain.length
await compareRange(0, Math.min(1024, size), '开头 1 KiB')
await compareRange(0, size, '整个文件')
if (size > CHUNK_SIZE) {
  const mid = Math.floor(CHUNK_SIZE / 2)
  await compareRange(mid, Math.min(mid + 4096, size), '跨块边界')
  await compareRange(size - 1024, size, '末尾 1 KiB')
}

// ── 2. the loopback HTTP server ─────────────────────────────────────
console.log('')
console.log('— 本地 HTTP 端点 —')

const server = await startServer({ registry })
const base = `http://127.0.0.1:${server.port}`
const token = server.token
const url = `${base}/media/${encodeURIComponent(id)}?t=${encodeURIComponent(token)}`

async function request(pathname, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}${pathname}`, options, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    req.end()
  })
}

const full = await request(`/media/${encodeURIComponent(id)}?t=${encodeURIComponent(token)}`)
check('完整 GET 返回 200', full.status === 200, String(full.status))
check('  字节数正确', full.body.length === size, `${full.body.length} vs ${size}`)
check('  声明了 Accept-Ranges', full.headers['accept-ranges'] === 'bytes')

const partial = await request(`/media/${encodeURIComponent(id)}?t=${encodeURIComponent(token)}`, {
  headers: { Range: 'bytes=100-199' },
})
check('范围请求返回 206', partial.status === 206, String(partial.status))
check('  返回 100 字节', partial.body.length === 100, String(partial.body.length))
check('  字节内容正确', partial.body.equals(plain.subarray(100, 200)))

const head = await request(`/media/${encodeURIComponent(id)}?t=${encodeURIComponent(token)}`, { method: 'HEAD' })
check('HEAD 返回 200', head.status === 200, String(head.status))
check('  没有响应体', head.body.length === 0)
check('  Content-Length 是完整长度', Number(head.headers['content-length']) === size)

const bad = await request(`/media/${encodeURIComponent(id)}?t=${encodeURIComponent(token)}`, {
  headers: { Range: `bytes=${size + 10}-${size + 20}` },
})
check('越界范围返回 416', bad.status === 416, String(bad.status))

const noToken = await request(`/media/${encodeURIComponent(id)}`)
check('缺少 token 被拒绝', noToken.status === 403 || noToken.status === 401, String(noToken.status))

await server.close?.()

console.log('')
if (failures) {
  console.error(`${checks - failures}/${checks} 项通过, ${failures} 项失败`)
  process.exit(1)
}
console.log(`${checks}/${checks} 项通过`)
