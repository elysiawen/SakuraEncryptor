/**
 * End-to-end check of the assembled app: shell, player window, music window and
 * the download path — one Electron launch, four phases.
 *
 * Merged from verify-shell / verify-stage / verify-music / verify-downloads.
 * All four built the same main process: `registerIpc` over a real local server
 * plus a real `BrowserWindow`, then printed the same PASS/FAIL lines. Four
 * files meant four Electron starts, four `registerIpc` assemblies and four
 * copies of the output format to keep in sync, for one subsystem that is
 * assembled once in `index.js`.
 *
 * Electron fires `whenReady` exactly once, so four independent listeners cannot
 * coexist; the phases run in sequence inside one. Isolation comes from two
 * things the originals got for free by being separate processes:
 *
 *   - `Storage` and `Security` are handed a database opened under
 *     `app.getPath('userData')` by the phase that builds them, so no phase sees
 *     another's profiles or launch lock.
 *   - IPC handlers are process-global, so each phase's registration is torn
 *     down when it ends (see `resetIpc`) instead of colliding with the next.
 *
 *   node node_modules/electron/cli.js scripts/verify-app.mjs
 */
import { BrowserWindow, app, ipcMain, webContents } from 'electron'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { MediaRegistry } from '../src/main/media-router.js'
import { openDatabase } from '../src/main/db.js'
import { startServer } from '../src/main/server.js'
import { Storage } from '../src/main/storage.js'
import { Security } from '../src/main/security.js'
import { CloudService } from '../src/main/cloud.js'
import { LocalLibrary } from '../src/main/local-fs.js'
import { JobQueue } from '../src/main/jobs.js'
import { DownloadQueue } from '../src/main/downloads.js'
import { createTray } from '../src/main/tray.js'
import { registerIpc } from '../src/main/ipc.js'
import { applyLanguage, t } from '../src/main/i18n.js'
import { encryptFile } from '../src/main/ske-writer.js'
import { deriveNameKey, encryptName } from '../src/main/ske-names.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(here, '..')

// Must happen before ready: anything that resolved a userData path at import
// time would otherwise land in the real profile. Each phase moves it again.
const sandboxRoot = path.join(os.tmpdir(), `ske-app-${process.pid}`)
app.setPath('userData', sandboxRoot)

// Phases close windows in the middle of the run, and without a listener
// Electron quits as soon as the last one closes.
app.on('window-all-closed', () => {})

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Every assertion from all four scripts, tagged with the phase that made it. */
const results = []
function check(phase, label, condition, detail = '') {
  results.push({
    phase,
    label,
    ok: !!condition,
    // One line per result: a stack trace from a phase would otherwise be
    // reflowed by every log reader that expects the PASS/FAIL shape.
    detail: String(detail ?? '').replace(/\s*\r?\n\s*/g, ' ').trim(),
  })
}

/**
 * Channels registered by the phase that is running.
 *
 * `registerIpc` installs ~90 process-global handlers, and each phase needs its
 * own deps (a different `mainWindow`, a different `takeStagePayload`), so the
 * previous phase's set has to go before the next one installs. `ipcMain` cannot
 * enumerate handled channels — `eventNames()` only reports `on` listeners — so
 * the two registration methods are wrapped once here to record what was added.
 */
const ipcChannels = { handlers: new Set(), listeners: new Set() }
const addHandler = ipcMain.handle.bind(ipcMain)
const addListener = ipcMain.on.bind(ipcMain)
ipcMain.handle = (channel, fn) => {
  ipcChannels.handlers.add(channel)
  return addHandler(channel, fn)
}
ipcMain.on = (channel, fn) => {
  ipcChannels.listeners.add(channel)
  return addListener(channel, fn)
}

function resetIpc() {
  for (const channel of ipcChannels.handlers) ipcMain.removeHandler(channel)
  for (const channel of ipcChannels.listeners) ipcMain.removeAllListeners(channel)
  ipcChannels.handlers.clear()
  ipcChannels.listeners.clear()
}

/** Point userData at this phase's own directory, then hand out its path. */
async function useUserData(phase) {
  const dir = path.join(sandboxRoot, phase)
  await fsp.mkdir(dir, { recursive: true })
  app.setPath('userData', dir)
  return dir
}

/** The one database a phase's stores share, inside that phase's userData. */
function phaseDb(dir) {
  return openDatabase(path.join(dir, 'ske.db'))
}

function destroyWindows() {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.destroy()
  }
}

/**
 * Run one phase with its own userData directory, IPC namespace and clock.
 *
 * A phase that hangs records a failure and the run moves on: the remaining
 * phases cover different subsystems, so one broken window loader should not
 * hide their verdicts.
 */
async function runPhase(phase, fn, budgetMs) {
  // Leftovers from a phase that timed out would be visible to this one.
  destroyWindows()
  resetIpc()

  const dir = await useUserData(phase)
  const collect = (label, condition, detail = '') => check(phase, label, condition, detail)
  const started = Date.now()

  let timer = null
  let timedOut = false
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      timedOut = true
      resolve(null)
    }, budgetMs)
  })

  try {
    await Promise.race([fn({ phase, dir, check: collect }), timeout])
  } catch (err) {
    collect('测试执行未抛异常', false, err?.stack || err?.message || String(err))
  } finally {
    clearTimeout(timer)
  }

  if (timedOut) {
    collect(`阶段在 ${Math.round(budgetMs / 1000)}s 内完成`, false, '阶段超时，后续阶段继续执行')
  }

  // Windows first: a `closed` hook can still reach into this phase's IPC api.
  // The directory is left in place until the run ends: Chromium holds the first
  // phase's profile open and would recreate its caches around a mid-run delete.
  destroyWindows()
  await wait(50)
  resetIpc()

  return Date.now() - started
}

// --- shell -----------------------------------------------------------------

/**
 * The shell plus the M1 platform layers: preload bridge, tray, profile and
 * settings round-trips, the language switch, the launch lock, and what survives
 * a restart.
 */
async function phaseShell({ check, dir }) {
  const registry = new MediaRegistry()
  const db = phaseDb(dir)
  const storage = new Storage({ db })
  const security = new Security({ db })

  await storage.load()
  // Pin the language: the default is `auto`, which follows the OS, and the
  // assertions below are spelled in one language. `index.js` does this before
  // any window exists; the harness has to match, or the tray below would be
  // built from unresolved keys.
  await storage.patchSettings({ language: 'zh-CN' })
  applyLanguage(storage.settings.language, app.getLocale())
  await security.load()

  const server = await startServer({ registry, rendererDir: path.join(rootDir, 'out/renderer') })

  let mainWindow = null
  const cloud = new CloudService()
  const localLibrary = new LocalLibrary()

  try {
    registerIpc({
      storage,
      security,
      registry,
      cloud,
      localLibrary,
      jobs: new JobQueue({}),
      downloads: new DownloadQueue({ registry, cloud, localLibrary }),
      serverInfo: () => ({ origin: server.origin, token: server.token }),
      mainWindow: () => mainWindow,
      openWindow: () => null,
    })

    mainWindow = new BrowserWindow({
      show: false,
      width: 1280,
      height: 820,
      webPreferences: {
        preload: path.join(rootDir, 'src/preload/index.cjs'),
        contextIsolation: true,
        sandbox: true,
      },
    })

    try {
      await mainWindow.loadURL(`${server.origin}/`)
      // Let Vue mount and the bootstrap() IPC round-trips settle.
      await wait(1200)

      const dom = await mainWindow.webContents.executeJavaScript(`({
        bridge: typeof window.ske === 'object' && typeof window.ske.vault?.list === 'function',
        sidebar: !!document.querySelector('.sidebar'),
        navItems: document.querySelectorAll('.nav-item').length,
        // The topbar is gone; the active nav item is the current section now.
        heading: (document.querySelector('.nav-item.active') || {}).textContent || '',
        bootError: !!document.querySelector('.boot-error'),
        downloadsBridge: typeof window.ske.downloads?.add === 'function',
        newWindowBridge: typeof window.ske.app?.newWindow === 'function',
        openFileBridge: typeof window.ske.local?.openFile === 'function',
        stageBridge: typeof window.ske.player?.openWindow === 'function',
      })`)

      check('preload 桥可用', dom.bridge)
      check('侧边栏已渲染', dom.sidebar)
      check('导航项数量为 5', dom.navItems === 5, `actual=${dom.navItems}`)
      check('默认进入云端库', dom.heading.trim() === '云端库', `actual=${dom.heading.trim()}`)
      check('没有启动错误页', !dom.bootError)
      check('下载桥已挂载', dom.downloadsBridge)
      check('多窗口桥已挂载', dom.newWindowBridge)
      check('文件关联桥已挂载', dom.openFileBridge)
      check('播放子窗口桥已挂载', dom.stageBridge)

      // --- player window ----------------------------------------------------
      // Video and images open here, so the shell must stay untouched behind it.
      const stageWin = new BrowserWindow({
        show: false,
        width: 900,
        height: 560,
        webPreferences: {
          preload: path.join(rootDir, 'src/preload/index.cjs'),
          contextIsolation: true,
          sandbox: true,
        },
      })

      try {
        await stageWin.loadURL(`${server.origin}/stage.html`)
        await wait(900)

        const stageDom = await stageWin.webContents.executeJavaScript(`({
          shell: !!document.querySelector('.stage-shell'),
          payloadBridge: typeof window.ske.player?.payload === 'function',
          windowBridge: typeof window.ske.window?.close === 'function',
          noSidebar: !document.querySelector('.sidebar'),
        })`)

        check('播放子窗口可加载', stageDom.shell)
        check('播放子窗口桥可用', stageDom.payloadBridge && stageDom.windowBridge)
        check('播放子窗口不挂载主界面', stageDom.noSidebar)
      } finally {
        stageWin.destroy()
      }

      // --- tray -------------------------------------------------------------
      let trayOk = false
      try {
        const tray = createTray({
          iconPath: path.join(rootDir, '..', 'icon.ico'),
          t,
          onShow: () => {},
          onNewWindow: () => {},
          onQuit: () => {},
        })
        trayOk = !tray.isDestroyed()
        tray.destroy()
      } catch {
        trayOk = false
      }
      check('托盘图标可创建', trayOk)

      // --- profile round-trip through the real IPC handlers -----------------
      const saved = await mainWindow.webContents.executeJavaScript(`
        window.ske.vault.save({
          name: '冒烟测试',
          server: 'https://alist.example.com/',
          username: 'tester',
          password: 'alist-secret',
          skePassword: 'media-secret',
          basePath: '/encrypted',
        })
      `)
      check('保存配置成功', saved.ok, saved.error || '')
      check('服务器地址已规范化', saved.profile?.server === 'https://alist.example.com', saved.profile?.server)
      check('配置不泄露密码', !JSON.stringify(saved).includes('alist-secret'))

      const relisted = await mainWindow.webContents.executeJavaScript('window.ske.vault.list()')
      check('配置可列出', relisted.profiles?.length === 1, `count=${relisted.profiles?.length}`)
      check('记录已存密码', relisted.profiles?.[0]?.hasSkePassword === true)

      // --- settings round-trip ----------------------------------------------
      const patched = await mainWindow.webContents.executeJavaScript(
        `window.ske.settings.patch({ cache: { blockEnabled: true, blockLimitMB: 2048 } })`,
      )
      check('设置写入成功', patched.ok && patched.settings?.cache?.blockEnabled === true)
      check('设置深合并保留其他字段', patched.settings?.cache?.thumbLimitMB === 128, patched.settings?.cache?.thumbLimitMB)

      // --- language switch --------------------------------------------------
      // Drives the real dropdown: a native `change` is what the settings card
      // listens to, so this covers store → IPC → repaint end to end rather than
      // asserting that a function exists.
      //
      // The window has to be shown first. `<Transition mode="out-in">` waits
      // for `transitionend`, and a hidden BrowserWindow never paints, so the
      // outgoing view would never leave and the route change would stall.
      mainWindow.show()
      await wait(400)

      await mainWindow.webContents.executeJavaScript(`location.hash = '#/settings'`)
      await wait(600)

      const zhHeading = await mainWindow.webContents.executeJavaScript(
        `(document.querySelector('.page-head h2') || {}).textContent || ''`,
      )
      check('设置页使用中文标题', zhHeading.trim() === '设置', zhHeading.trim())

      const switched = await mainWindow.webContents.executeJavaScript(`(() => {
        const select = document.querySelector('select.lang')
        if (!select) return false
        select.value = 'en-US'
        select.dispatchEvent(new Event('change'))
        return true
      })()`)
      check('语言下拉框可用', switched)
      await wait(800)

      const afterSwitch = await mainWindow.webContents.executeJavaScript(`({
        heading: (document.querySelector('.page-head h2') || {}).textContent || '',
        lang: document.documentElement.lang,
        nav: (document.querySelector('.nav-item.active') || {}).textContent || '',
        theme: (document.querySelector('.utility-btn') || {}).textContent || '',
      })`)
      check('切换后标题为英文', afterSwitch.heading.trim() === 'Settings', afterSwitch.heading.trim())
      check('切换后 html lang 同步', afterSwitch.lang === 'en-US', afterSwitch.lang)
      check('切换后侧栏导航为英文', afterSwitch.nav.trim() === 'Settings', afterSwitch.nav.trim())
      // The label follows the active theme ("Dark" on the default one), so only
      // the language is asserted here.
      check('切换后主题按钮为英文', /^(Light|Dark)$/.test(afterSwitch.theme.trim()), afterSwitch.theme.trim())

      const storedLanguage = await mainWindow.webContents.executeJavaScript(
        `window.ske.settings.get().then((res) => res.settings.language)`,
      )
      check('语言选择已落盘', storedLanguage === 'en-US', String(storedLanguage))

      // Back to Chinese: the rest of the run keeps the expectations it started
      // with.
      await mainWindow.webContents.executeJavaScript(`(() => {
        const select = document.querySelector('select.lang')
        select.value = 'zh-CN'
        select.dispatchEvent(new Event('change'))
      })()`)
      await wait(600)
      mainWindow.hide()

      // --- launch lock ------------------------------------------------------
      const enabled = await mainWindow.webContents.executeJavaScript(
        `window.ske.security.setPassword('lock-pass-123')`,
      )
      check('启用启动锁', enabled.ok && enabled.state?.enabled === true, enabled.error || '')

      const wrong = await mainWindow.webContents.executeJavaScript(
        `window.ske.security.lock().then(() => window.ske.security.unlock('nope'))`,
      )
      check('错误密码被拒绝', wrong.ok === false && /不正确/.test(wrong.error || ''), wrong.error || '')

      const right = await mainWindow.webContents.executeJavaScript(
        `window.ske.security.unlock('lock-pass-123')`,
      )
      check('正确密码可解锁', right.ok && right.state?.unlocked === true, right.error || '')

      const changed = await mainWindow.webContents.executeJavaScript(
        `window.ske.security.setPassword('new-pass-456', 'wrong-current')`,
      )
      check('修改密码需验证旧密码', changed.ok === false, changed.error || '')

      // --- persistence across a "restart" -----------------------------------
      // Same userData directory as this phase, so it reads what the run wrote.
      const reloaded = new Storage({ db: phaseDb(dir) })
      await reloaded.load()
      check('配置已落盘', reloaded.listProfiles().profiles.length === 1)
      check(
        '密码以密封形式保存',
        !JSON.stringify(reloaded.db.prepare('SELECT * FROM profiles').all()).includes('alist-secret'),
      )

      const reloadedSecurity = new Security({ db: phaseDb(dir) })
      await reloadedSecurity.load()
      check('锁配置已落盘', reloadedSecurity.isEnabled())
      check(
        '落盘的是哈希而非明文',
        !JSON.stringify(reloadedSecurity.db.prepare('SELECT record FROM security WHERE id = 1').get())
          .includes('lock-pass-123'),
      )
    } catch (err) {
      check('测试执行未抛异常', false, err.message)
    }
  } finally {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy()
    await registry.closeAll()
    await server.close()
  }
}

// --- player window ---------------------------------------------------------

const STAGE_PASSWORD = 'stage-pass'

// 1×1 PNG: enough for <img> to reach the network layer, tiny enough to inline.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

/**
 * The player window with a real decrypted image: the payload hand-off, the
 * media actually rendering, and the registry session released on close.
 */
async function phaseStage({ check, dir }) {
  const registry = new MediaRegistry()
  const db = phaseDb(dir)
  const storage = new Storage({ db })
  const security = new Security({ db })
  const cloud = new CloudService()
  const localLibrary = new LocalLibrary()
  let server = null
  let stageWin = null
  let ipcApi = null

  try {
    await storage.load()
    await security.load()
    server = await startServer({ registry, rendererDir: path.join(rootDir, 'out/renderer') })

    const libraryDir = path.join(dir, 'library')
    await fsp.mkdir(libraryDir, { recursive: true })

    const pngPath = path.join(dir, 'pixel.png')
    await fsp.writeFile(pngPath, PNG)

    const nameKey = deriveNameKey(STAGE_PASSWORD)
    await encryptFile({
      src: pngPath,
      dst: path.join(libraryDir, `${encryptName('pixel.png', nameKey)}.ske`),
      password: STAGE_PASSWORD,
    })

    localLibrary.unlock(STAGE_PASSWORD)
    localLibrary.setRoot(libraryDir)
    const listing = await localLibrary.list('/')
    const entry = listing.entries.find((item) => item.name === 'pixel.png')
    check('图片容器已就绪', !!entry, JSON.stringify(listing.entries.map((e) => e.name)))

    const payload = {
      item: { mode: 'local', path: entry.path, name: entry.name, kind: 'image' },
      playlist: [],
      index: 0,
    }

    // The real main process consumes the payload once; mirror that here.
    let pendingPayload = payload

    ipcApi = registerIpc({
      storage,
      security,
      registry,
      cloud,
      localLibrary,
      jobs: new JobQueue({}),
      downloads: new DownloadQueue({ registry, cloud, localLibrary }),
      serverInfo: () => ({ origin: server.origin, token: server.token }),
      mainWindow: () => stageWin,
      openWindow: () => null,
      openStage: () => true,
      takeStagePayload: (id) => {
        if (!stageWin || id !== stageWin.webContents.id) return null
        const value = pendingPayload
        pendingPayload = null
        return value
      },
      onLock: () => {},
    })

    stageWin = new BrowserWindow({
      show: false,
      width: 900,
      height: 560,
      webPreferences: {
        preload: path.join(rootDir, 'src/preload/index.cjs'),
        contextIsolation: true,
        sandbox: true,
      },
    })

    const stageContentsId = stageWin.webContents.id
    stageWin.on('closed', () => ipcApi.releaseMediaFor(stageContentsId))

    await stageWin.loadURL(`${server.origin}/stage.html`)
    await wait(1200)

    const dom = await stageWin.webContents.executeJavaScript(`(() => {
      // The image stage lives inside the stage-shell wrapper (no bare .stage).
      const img = document.querySelector('.stage-shell img')
      return {
        shell: !!document.querySelector('.stage-shell'),
        noShellChrome: !document.querySelector('.sidebar') && !document.querySelector('.topbar'),
        imgSrc: img ? img.src : '',
        title: document.title,
        booting: !!document.querySelector('.boot'),
      }
    })()`)

    check('播放窗口渲染出舞台', dom.shell)
    check('播放窗口没有主界面外壳', dom.noShellChrome)
    check('播放窗口显示图片元素', !!dom.imgSrc, dom.imgSrc)
    check('图片走解密端点', dom.imgSrc.startsWith(`${server.origin}/media/`), dom.imgSrc)
    check('窗口标题使用文件名', dom.title.includes('pixel.png'), dom.title)
    check('加载态已结束', !dom.booting)
    check('注册表里有 1 个会话', registry.sessions.size === 1, `actual=${registry.sessions.size}`)

    const second = await stageWin.webContents.executeJavaScript('window.ske.player.payload()')
    check('初始载荷只消费一次', second.ok && second.payload === null, JSON.stringify(second.payload))

    stageWin.close()
    await wait(500)
    check('关闭窗口释放解密会话', registry.sessions.size === 0, `actual=${registry.sessions.size}`)
  } catch (err) {
    check('测试执行未抛异常', false, err.message)
  } finally {
    if (stageWin && !stageWin.isDestroyed()) stageWin.destroy()
    await registry.closeAll()
    await server?.close()
  }
}

// --- music window ----------------------------------------------------------

/**
 * The music window mirrors the shell's transport over IPC:
 *
 *   shell (fake) --publish--> main --> stage window
 *   stage window --command--> main --> shell (fake)
 *
 * That link is easy to break silently — the window then just sits on "正在解密"
 * until its fallback message appears — so this drives the real channels.
 */
async function phaseMusic({ check, dir }) {
  const registry = new MediaRegistry()
  const db = phaseDb(dir)
  const storage = new Storage({ db })
  const security = new Security({ db })
  const cloud = new CloudService()
  const localLibrary = new LocalLibrary()

  let server = null
  let shellWin = null
  let stageWin = null
  let stageOwnerId = 0
  let pendingPayload = null

  function openStage(payload, ownerId = 0) {
    if (ownerId) stageOwnerId = ownerId

    if (stageWin && !stageWin.isDestroyed()) {
      stageWin.webContents.send('stage:load', payload)
      return true
    }

    const win = new BrowserWindow({
      show: false,
      frame: false,
      width: 1024,
      height: 640,
      webPreferences: {
        preload: path.join(rootDir, 'src/preload/index.cjs'),
        contextIsolation: true,
        sandbox: true,
      },
    })

    stageWin = win
    pendingPayload = payload
    win.on('closed', () => {
      if (stageWin === win) stageWin = null
    })
    win.loadURL(`${server.origin}/stage.html`)
    return true
  }

  try {
    await storage.load()
    await security.load()
    server = await startServer({
      registry,
      rendererDir: path.join(rootDir, 'out/renderer'),
    })

    registerIpc({
      storage,
      security,
      registry,
      cloud,
      localLibrary,
      jobs: new JobQueue({}),
      downloads: new DownloadQueue({ registry, cloud, localLibrary }),
      serverInfo: () => ({ origin: server.origin, token: server.token }),
      mainWindow: () => shellWin,
      openWindow: () => null,
      openStage,
      takeStagePayload: () => {
        const value = pendingPayload
        pendingPayload = null
        return value
      },
      stageWindows: () => (stageWin ? [stageWin] : []),
      stageOwnerOf: (id) =>
        stageWin && stageWin.webContents.id === id && stageOwnerId ? webContents.fromId(stageOwnerId) : null,
      closeMusicStage: () => {},
      onLock: () => {},
    })

    // Stand-in for the shell: it answers `sync` with a canned transport, which
    // is exactly what App.vue publishes.
    shellWin = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: path.join(rootDir, 'src/preload/index.cjs'),
        contextIsolation: true,
        sandbox: true,
      },
    })
    await shellWin.loadURL('data:text/html,<title>shell</title><body>shell</body>')

    await shellWin.webContents.executeJavaScript(`
      window.__commands = [];
      window.ske.player.onCommand((command) => {
        window.__commands.push(command);
        window.ske.player.publish({
          url: 'http://127.0.0.1:1/fake-stream',
          name: '合成音乐.flac',
          mime: 'audio/flac',
          size: 18 * 1024 * 1024,
          playing: true,
          currentTime: 42,
          duration: 200,
          volume: 0.8,
          muted: false,
          playlist: [
            { name: '合成音乐.flac', path: '/a' },
            { name: '第二首.flac', path: '/b' },
          ],
          index: 0,
          loading: false,
          error: '',
        });
      });
      true;
    `)

    const opened = await shellWin.webContents.executeJavaScript(`
      window.ske.player.openWindow({
        item: { mode: 'local', path: '/a', name: '合成音乐.flac', kind: 'audio' },
        playlist: [
          { name: '合成音乐.flac', path: '/a' },
          { name: '第二首.flac', path: '/b' },
        ],
        index: 0,
      })
    `)
    check('音乐窗口已打开', opened?.ok && opened.opened, JSON.stringify(opened))

    await wait(1200)
    check('主进程记住了打开者', stageOwnerId === shellWin.webContents.id, `owner=${stageOwnerId}`)

    // The window itself asks for the current transport on mount.
    const commands = await shellWin.webContents.executeJavaScript('window.__commands')
    check(
      '窗口打开后请求了状态',
      commands.some((command) => command?.type === 'sync'),
      JSON.stringify(commands),
    )

    const dom = await stageWin.webContents.executeJavaScript(`(() => {
      const seek = document.querySelector('.seek');
      return {
        titlebar: !!document.querySelector('.titlebar'),
        dragging: !!document.querySelector('.titlebar'),
        track: document.querySelector('.track')?.textContent?.trim() || '',
        elapsed: document.querySelector('.seek-row .time')?.textContent?.trim() || '',
        seekMax: seek ? Number(seek.max) : 0,
        empty: !!document.querySelector('.empty'),
        queueOpen: !!document.querySelector('.queue'),
      };
    })()`)

    check('音乐窗口有自己的标题栏', dom.titlebar)
    check('状态已同步到窗口', !dom.empty, JSON.stringify(dom))
    // The stream cannot be read here, so the title falls back to the file name
    // without its extension.
    check('曲名回退到文件名', dom.track === '合成音乐', dom.track)
    check('进度来自主窗口状态', dom.elapsed === '0:42', dom.elapsed)
    check('时长来自主窗口状态', dom.seekMax === 200, `max=${dom.seekMax}`)

    // Clicking play must reach the shell, not a local audio element.
    await stageWin.webContents.executeJavaScript(
      "document.querySelector('.round.main').click(); true",
    )
    await wait(300)
    const afterClick = await shellWin.webContents.executeJavaScript('window.__commands')
    check(
      '播放按钮的指令到达主窗口',
      afterClick.some((command) => command?.type === 'toggle'),
      JSON.stringify(afterClick),
    )

    // Closing the window must not touch the shell: it is the one playing.
    stageWin.close()
    await wait(400)
    check('关闭音乐窗口后主窗口仍在', !shellWin.isDestroyed())

    const stillAlive = await shellWin.webContents.executeJavaScript('1 + 1')
    check('主窗口仍可执行脚本', stillAlive === 2)
    check('注册表没有泄漏会话', registry.sessions.size === 0, `actual=${registry.sessions.size}`)
  } catch (err) {
    check('测试执行未抛异常', false, err.stack || err.message)
  } finally {
    if (stageWin && !stageWin.isDestroyed()) stageWin.destroy()
    if (shellWin && !shellWin.isDestroyed()) shellWin.destroy()
    await registry.closeAll()
    await server?.close()
  }
}

// --- downloads -------------------------------------------------------------

const DOWNLOAD_PASSWORD = 'download-pass'

/** Wait until `predicate(snapshot)` holds, or give up after `timeout`. */
async function waitFor(queue, predicate, timeout = 20_000) {
  const started = Date.now()
  for (;;) {
    const snapshot = queue.snapshot()
    if (predicate(snapshot)) return snapshot
    if (Date.now() - started > timeout) throw new Error('等待下载完成超时')
    await wait(50)
  }
}

/**
 * The download path: encrypt a real container, download it back through the
 * same `MediaRegistry` stream the player uses. A download has to be
 * byte-identical to the original plaintext — a decrypting player can survive a
 * wrong block and a download cannot.
 */
async function phaseDownloads({ check, dir }) {
  const registry = new MediaRegistry()
  const localLibrary = new LocalLibrary()
  const libraryDir = path.join(dir, 'library')
  const outputDir = path.join(dir, 'out')

  try {
    await fsp.mkdir(libraryDir, { recursive: true })
    await fsp.mkdir(outputDir, { recursive: true })

    const plain = Buffer.from('Sakura Encryptor download round-trip\n'.repeat(4096), 'utf8')
    const srcPath = path.join(dir, 'sample.txt')
    await fsp.writeFile(srcPath, plain)

    const nameKey = deriveNameKey(DOWNLOAD_PASSWORD)
    const container = path.join(libraryDir, `${encryptName('sample.txt', nameKey)}.ske`)
    await encryptFile({ src: srcPath, dst: container, password: DOWNLOAD_PASSWORD })

    localLibrary.unlock(DOWNLOAD_PASSWORD)
    localLibrary.setRoot(libraryDir)
    const listing = await localLibrary.list('/')
    const entry = listing.entries.find((item) => item.name === 'sample.txt')
    check('本地列表显示解密后的文件名', !!entry, JSON.stringify(listing.entries.map((e) => e.name)))

    const queue = new DownloadQueue({
      registry,
      // The download path only calls cloud for cloud-mode jobs.
      cloud: { get: () => { throw new Error('unused') }, resolve: () => { throw new Error('unused') } },
      localLibrary,
    })

    queue.add({ mode: 'local', path: entry.path, name: entry.name, destDir: outputDir })
    const first = await waitFor(queue, (snapshot) => snapshot[0]?.status === 'done' || snapshot[0]?.status === 'failed')

    check('下载任务完成', first[0]?.status === 'done', first[0]?.error || first[0]?.status)
    check('记录了明文总长度', first[0]?.totalBytes === plain.length, `actual=${first[0]?.totalBytes}`)
    check('进度到达 100%', first[0]?.doneBytes === plain.length, `actual=${first[0]?.doneBytes}`)

    const outPath = first[0]?.outPath
    const written = outPath ? await fsp.readFile(outPath) : Buffer.alloc(0)
    check('落盘文件名是明文名', path.basename(outPath || '') === 'sample.txt', path.basename(outPath || ''))
    check('下载内容与原文一致', written.equals(plain), `written=${written.length}`)

    // A second download of the same name must not clobber the first one.
    queue.add({ mode: 'local', path: entry.path, name: entry.name, destDir: outputDir })
    const second = await waitFor(queue, (snapshot) => snapshot.length === 2 && snapshot.every((job) => job.status === 'done'))
    const names = second.map((job) => path.basename(job.outPath)).sort()
    check('同名下载自动改名', names.join(',') === 'sample (2).txt,sample.txt', names.join(','))

    // Cancelling a queued job must remove it without touching the disk.
    const cancelled = queue.add({ mode: 'local', path: entry.path, name: 'cancel-me.txt', destDir: outputDir })
    check('取消排队中的任务', queue.cancel(cancelled.id) === true)
    const afterCancel = await waitFor(queue, (snapshot) => snapshot.find((job) => job.id === cancelled.id)?.status === 'cancelled')
    check('取消后状态为 cancelled', afterCancel.find((job) => job.id === cancelled.id)?.status === 'cancelled')

    const cleared = queue.clearFinished()
    check('清理已完成任务', cleared.length === 0, `left=${cleared.length}`)
  } catch (err) {
    check('测试执行未抛异常', false, err.message)
  } finally {
    await registry.closeAll()
  }
}

// --- reporting -------------------------------------------------------------

/**
 * Print one block per phase, then a single summary line.
 *
 * `verify-all.mjs` reads the last line matching `N/N 项通过` and greps the
 * `FAIL` lines for detail, so the summary is printed exactly once, at the end,
 * and the phase headers stay out of both patterns.
 *
 * Synchronous writes: `app.exit()` drops buffered pipe output.
 */
function report(timings = {}) {
  const groups = new Map()
  for (const item of results) {
    if (!groups.has(item.phase)) groups.set(item.phase, [])
    groups.get(item.phase).push(item)
  }

  const lines = []
  for (const [phase, items] of groups) {
    lines.push(`— ${phase} —`)
    for (const item of items) {
      lines.push(`${item.ok ? 'PASS' : 'FAIL'}  ${item.label}${item.detail ? '  → ' + item.detail : ''}`)
    }
    lines.push('')
  }

  const spent = Object.entries(timings)
    .map(([phase, ms]) => `${phase} ${(ms / 1000).toFixed(1)}s`)
    .join(', ')
  if (spent) lines.push(`耗时: ${spent}`)

  const failed = results.filter((item) => !item.ok)
  lines.push(`${results.length - failed.length}/${results.length} 项通过`)
  fs.writeSync(1, lines.join('\n') + '\n')

  return failed.length
}

/**
 * Delete the sandbox root.
 *
 * Chromium's profile files under the first phase's userData directory stay open
 * for the life of the process, so `rm` can hit EBUSY on Windows even after every
 * window is gone — the original per-script runs left the same directory behind
 * (Electron 33, Windows). Retried a few times, then left alone: a temp directory
 * is not worth failing a green run over.
 */
async function removeSandbox(dir) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    if (!fs.existsSync(dir)) return
    await wait(200)
  }
}

// Whole-run backstop: the per-phase clocks are the real limit, this only fires
// if one of them somehow fails to interrupt a hung phase.
const watchdog = setTimeout(async () => {
  check('全局', '整体在 150s 内完成', false, '阶段卡死，输出已完成的部分')
  destroyWindows()
  await removeSandbox(sandboxRoot)
  const failed = report()
  app.exit(failed ? 1 : 0)
}, 150_000)

app.whenReady().then(async () => {
  const timings = {}
  try {
    timings.shell = await runPhase('shell', phaseShell, 60_000)
    timings.stage = await runPhase('stage', phaseStage, 45_000)
    timings.music = await runPhase('music', phaseMusic, 45_000)
    timings.downloads = await runPhase('downloads', phaseDownloads, 40_000)
  } finally {
    clearTimeout(watchdog)
    await removeSandbox(sandboxRoot)
    destroyWindows()
    const failed = report(timings)
    app.exit(failed ? 1 : 0)
  }
})
