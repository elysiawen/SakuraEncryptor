// Sandboxed preload: only the bridge surface below crosses into the renderer.
// Keep this CJS — sandboxed preloads cannot be ES modules.
const { contextBridge, ipcRenderer, webUtils } = require('electron')

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args)
const send = (channel, ...args) => ipcRenderer.send(channel, ...args)

contextBridge.exposeInMainWorld('ske', {
  app: {
    info: () => invoke('app:info'),
    newWindow: (route) => invoke('window:new', route),
  },

  /** Theme is per-document, so a toggle in one window is pushed to the others. */
  theme: {
    broadcast: (theme) => invoke('theme:broadcast', theme),
    onChange: (callback) => {
      const handler = (_event, theme) => callback(theme)
      ipcRenderer.on('theme:changed', handler)
      return () => ipcRenderer.removeListener('theme:changed', handler)
    },
  },

  /**
   * Interface language. Same shape as the theme bridge, but the payload is the
   * resolved locale code: `auto` is settled in main, where the OS locale is
   * readable, so no window has to re-derive it.
   */
  locale: {
    broadcast: (language) => invoke('locale:broadcast', language),
    onChange: (callback) => {
      const handler = (_event, code) => callback(code)
      ipcRenderer.on('locale:changed', handler)
      return () => ipcRenderer.removeListener('locale:changed', handler)
    },
  },

  /**
   * Launch gate. `unlock` takes every credential the user filled in
   * (`{ password, totp }`): the main process decides whether one is enough or
   * both are required, so the renderer never rules on that itself.
   */
  security: {
    state: () => invoke('security:state'),
    unlock: (input) => invoke('security:unlock', input),
    lock: () => invoke('security:lock'),
    setPassword: (password, currentPassword) => invoke('security:setPassword', password, currentPassword),
    disable: (input) => invoke('security:disable', input),
    setMatch: (match) => invoke('security:setMatch', match),
    totp: {
      begin: () => invoke('security:totpBegin'),
      confirm: (payload) => invoke('security:totpConfirm', payload),
      unbind: () => invoke('security:totpUnbind'),
    },
  },

  vault: {
    list: () => invoke('vault:list'),
    save: (profile) => invoke('vault:save', profile),
    remove: (id) => invoke('vault:delete', id),
    activate: (id) => invoke('vault:activate', id),
  },

  settings: {
    get: () => invoke('settings:get'),
    patch: (patch) => invoke('settings:patch', patch),
  },

  /**
   * The AList / OpenList server run on this machine. Nothing here accepts a
   * password from the renderer except the explicit "change account" call: the
   * admin password is generated in main and sealed with the OS keychain.
   */
  embedded: {
    state: () => invoke('embedded:state'),
    enable: (backendId) => invoke('embedded:enable', backendId),
    disable: () => invoke('embedded:disable'),
    reinstall: (backendId) => invoke('embedded:reinstall', backendId),
    /** Latest upstream release vs. the install; downloads nothing. */
    checkUpdate: () => invoke('embedded:checkUpdate'),
    /** Install the latest release, restarting the running server afterwards. */
    update: () => invoke('embedded:update'),
    setBackend: (backendId) => invoke('embedded:setBackend', backendId),
    setPort: (port) => invoke('embedded:setPort', port),
    setVersion: (version) => invoke('embedded:setVersion', version),
    setMirror: (mirror) => invoke('embedded:setMirror', mirror),
    account: () => invoke('embedded:account'),
    updateAccount: (patch) => invoke('embedded:updateAccount', patch),
    revealPassword: () => invoke('embedded:revealPassword'),
    randomPassword: () => invoke('embedded:randomPassword'),
    storages: () => invoke('embedded:storages'),
    drivers: () => invoke('embedded:drivers'),
    driverInfo: (driver) => invoke('embedded:driverInfo', driver),
    createStorage: (payload) => invoke('embedded:createStorage', payload),
    updateStorage: (payload) => invoke('embedded:updateStorage', payload),
    deleteStorage: (id) => invoke('embedded:deleteStorage', id),
    setStorageEnabled: (id, enabled) => invoke('embedded:setStorageEnabled', id, enabled),
    logs: () => invoke('embedded:logs'),
    openDir: () => invoke('embedded:openDir'),
    uninstall: (backendId) => invoke('embedded:uninstall', backendId),
    /** Progress and status while downloading / starting. Returns an unsubscribe. */
    onUpdate: (callback) => {
      const handler = (_event, state) => callback(state)
      ipcRenderer.on('embedded:update', handler)
      return () => ipcRenderer.removeListener('embedded:update', handler)
    },
  },

  dialog: {
    /** Existing container (decrypt / play). */
    pickFile: () => invoke('dialog:pickFile'),
    pickContainers: () => invoke('dialog:pickContainers'),
    /** Plaintext sources to encrypt; multiple files per pick. */
    pickSourceFiles: () => invoke('dialog:pickSourceFiles'),
    /** An image to use as the preview instead of the automatic frame sample. */
    pickCover: () => invoke('dialog:pickCover'),
    /** Files to upload to the current cloud folder, sizes included. */
    pickUploadFiles: () => invoke('dialog:pickUploadFiles'),
    pickDirectory: () => invoke('dialog:pickDirectory'),
    /** Executable of the external player used by "外部播放器". */
    pickPlayer: () => invoke('dialog:pickPlayer'),
  },

  /**
   * The libraries mounted as a WebDAV folder, so Explorer / Finder / Nautilus
   * can browse them like a drive — and write to them: a save is encrypted into
   * a container on the way in, so the drive stays plaintext to the user and
   * ciphertext on disk.
   */
  webdav: {
    info: () => invoke('webdav:info'),
    /**
     * `{ enabled?, port?, accounts? }` — persisted and rebound, so a mapped
     * drive survives. `accounts` replaces the whole share list, each entry
     * being `{ id?, name, token, username?, password?, kind, profileId, base }`.
     */
    update: (patch) => invoke('webdav:update', patch),
    /**
     * One folder of a share's target: `{ kind, profileId, path }` in,
     * `{ path, parent, directories }` out. Works while mounting is off.
     */
    browse: (target) => invoke('webdav:browse', target),
    open: (accountId) => invoke('webdav:open', accountId),
    /**
     * Windows-only: the WebClient file-size cap that stops Explorer (and any
     * player it hands a UNC path to) from opening large videos, and the admin
     * prompt that raises it.
     */
    sizeLimit: () => invoke('webdav:sizeLimit'),
    raiseSizeLimit: () => invoke('webdav:raiseSizeLimit'),
  },

  cloud: {
    /** `otpCode` is only needed when the profile has 2FA (OpenList answer 402). */
    connect: (profileId, otpCode = '') => invoke('cloud:connect', profileId, otpCode),
    status: (sessionId) => invoke('cloud:status', sessionId),
    disconnect: (sessionId) => invoke('cloud:disconnect', sessionId),
    /** `refresh` forces AList to bypass its directory cache (manual refresh). */
    list: (sessionId, path, refresh = false) => invoke('cloud:list', { sessionId, path, refresh }),
    /** File-manager writes take plaintext names; encryption happens in main. */
    mkdir: (payload) => invoke('cloud:mkdir', payload),
    rename: (payload) => invoke('cloud:rename', payload),
    remove: (payload) => invoke('cloud:remove', payload),
    /** `paths` are plaintext entries from one folder; `destination` a folder. */
    move: (payload) => invoke('cloud:move', payload),
  },

  local: {
    unlock: (password) => invoke('local:unlock', password),
    lock: () => invoke('local:lock'),
    status: () => invoke('local:status'),
    /** Configs: create or edit a folder's password, switch, or forget one. */
    saveLibrary: (payload) => invoke('local:saveLibrary', payload),
    selectLibrary: (id) => invoke('local:selectLibrary', id),
    removeLibrary: (id) => invoke('local:removeLibrary', id),
    list: (path) => invoke('local:list', path),
    play: (payload) => invoke('local:play', payload),
    /**
     * The opener window's one job: unlock the `.ske` it was created for. The
     * path stays in main; the password is all this call carries.
     */
    openFile: (password) => invoke('local:openFile', password),
    mkdir: (payload) => invoke('local:mkdir', payload),
    rename: (payload) => invoke('local:rename', payload),
    remove: (payload) => invoke('local:remove', payload),
  },

  jobs: {
    list: () => invoke('jobs:list'),
    /**
     * Record how to handle sources that will not stream: `'encrypt'` as-is, or
     * `'transcode'` first. The job still waits for `start`.
     */
    setStreamAction: (payload) => invoke('jobs:setStreamAction', payload),
    /** Per-row cover: a path, or `null` to fall back to the automatic sample. */
    setCover: (payload) => invoke('jobs:setCover', payload),
    /** Start one staged row. */
    start: (id, form) => invoke('jobs:start', { id, ...(form || {}) }),
    /** Start every staged row. */
    startAll: (form) => invoke('jobs:startAll', form || {}),
    add: (payload) => invoke('jobs:add', payload),
    cancel: (id) => invoke('jobs:cancel', id),
    clear: () => invoke('jobs:clear'),
    /** Returns an unsubscribe function so views can clean up on unmount. */
    onUpdate: (callback) => {
      const handler = (_event, snapshot) => callback(snapshot)
      ipcRenderer.on('jobs:update', handler)
      return () => ipcRenderer.removeListener('jobs:update', handler)
    },
  },

  downloads: {
    list: () => invoke('downloads:list'),
    add: (payload) => invoke('downloads:add', payload),
    addFolder: (payload) => invoke('downloads:addFolder', payload),
    addTree: (payload) => invoke('downloads:addTree', payload),
    scanCovers: (payload) => invoke('downloads:scanCovers', payload),
    cancel: (id) => invoke('downloads:cancel', id),
    clear: () => invoke('downloads:clear'),
    reveal: (id) => invoke('downloads:reveal', id),
    /** Finished rows: drop the record, or the file it points at as well. */
    forget: (id) => invoke('downloads:forget', id),
    deleteFile: (id) => invoke('downloads:deleteFile', id),
    /** Returns an unsubscribe function so views can clean up on unmount. */
    onUpdate: (callback) => {
      const handler = (_event, snapshot) => callback(snapshot)
      ipcRenderer.on('downloads:update', handler)
      return () => ipcRenderer.removeListener('downloads:update', handler)
    },
  },

  /**
   * Uploading is a write: the renderer picks local files, the main process
   * encrypts them into a temp container and streams that to AList. No password
   * and no local path ever reaches this bridge on the way back.
   */
  uploads: {
    list: () => invoke('uploads:list'),
    /** Dropped paths → `{ files, skipped, truncated }`, folders expanded in main. */
    prepare: (paths) => invoke('uploads:prepare', paths),
    /** Videos that cannot stream as-is, so the dialog can offer a transcode. */
    inspect: (payload) => invoke('uploads:inspect', payload),
    /** Stop a batch probe the dialog no longer waits on. */
    cancelInspect: (id) => invoke('uploads:inspectCancel', id),
    /** `{ id, done, total }` while a batch is being probed. */
    onInspectProgress: (callback) => {
      const handler = (_event, progress) => callback(progress)
      ipcRenderer.on('uploads:inspectProgress', handler)
      return () => ipcRenderer.removeListener('uploads:inspectProgress', handler)
    },
    add: (payload) => invoke('uploads:add', payload),
    cancel: (id) => invoke('uploads:cancel', id),
    clear: () => invoke('uploads:clear'),
    /** Finished rows: drop the record, or the cloud file it points at as well. */
    forget: (id) => invoke('uploads:forget', id),
    deleteRemote: (id) => invoke('uploads:deleteRemote', id),
    /** Returns an unsubscribe function so views can clean up on unmount. */
    onUpdate: (callback) => {
      const handler = (_event, snapshot) => callback(snapshot)
      ipcRenderer.on('uploads:update', handler)
      return () => ipcRenderer.removeListener('uploads:update', handler)
    },
  },

  /**
   * Every kind of media plays in its own window. The payload is handed over by
   * the main process, so this bridge never carries a password: only where to read.
   *
   * Audio is the exception in one respect: the stream itself lives in the shell
   * (so closing the music window cannot stop it), and the window is a remote
   * control. `publish` mirrors the shell transport there, `command` runs one of
   * its actions.
   */
  player: {
    openWindow: (payload) => invoke('player:openWindow', payload),
    /** Initial file for a freshly opened stage window, consumed once. */
    payload: () => invoke('player:payload'),
    /** Close the stage window: audio in the shell must not play over a video. */
    closeWindow: () => invoke('player:closeWindow'),
    /** A later pick reuses the open window instead of stacking another one. */
    onLoad: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('stage:load', handler)
      return () => ipcRenderer.removeListener('stage:load', handler)
    },
    /** Shell → main: mirror the audio transport to the music window. */
    publish: (state) => send('player:state', state),
    /** Shell: run a command forwarded from the music window. */
    onCommand: (callback) => {
      const handler = (_event, command) => callback(command)
      ipcRenderer.on('player:command', handler)
      return () => ipcRenderer.removeListener('player:command', handler)
    },
    /** Music window: ask the shell for its current transport. */
    command: (command) => invoke('player:command', command),
    /** Music window: transport snapshots published by the shell. */
    onState: (callback) => {
      const handler = (_event, state) => callback(state)
      ipcRenderer.on('player:state', handler)
      return () => ipcRenderer.removeListener('player:state', handler)
    },
    /** Launch a player on a decrypted stream URL; `exe` picks which one. */
    openExternal: (url, exe) => invoke('player:external', { url, exe }),
    /** Every player the machine can launch, for the "外部播放器" submenu. */
    listExternal: () => invoke('player:externalList'),
  },

  window: {
    close: () => invoke('window:close'),
    /** Grow the opener window to player size, once the user picks "open". */
    playerSize: () => invoke('window:playerSize'),
    /** Maximise state for the custom title bar's restore icon. */
    state: () => invoke('window:state'),
    minimize: () => invoke('window:minimize'),
    toggleMaximize: () => invoke('window:toggleMaximize'),
    /** Shape the window around the pages' combined ratio (comic spreads). */
    fitAspect: (aspect, chrome) => invoke('window:fitAspect', aspect, chrome),
    setAlwaysOnTop: (flag) => invoke('window:alwaysOnTop', !!flag),
    toggleFullScreen: () => invoke('window:toggleFullScreen'),
  },

  /**
   * The decrypted stream URL, so it can be pasted into an external player
   * (mpv, VLC, PotPlayer). Nothing else is ever put on the clipboard by the app.
   */
  clipboard: {
    write: (text) => invoke('clipboard:write', text),
  },

  /**
   * Text converter: the same deterministic name-key scheme as file names, so a
   * token is portable between this app, Android, the CLI and the web client.
   */
  text: {
    convert: (payload) => invoke('text:convert', payload),
  },

  media: {
    open: (payload) => invoke('media:open', payload),
    openCloud: (payload) => invoke('media:openCloud', payload),
    close: (id) => invoke('media:close', id),
    /** What the open container says about itself; `meta` is null when absent. */
    metadata: (id) => invoke('media:metadata', id),
    /**
     * What kind of media a container actually holds.
     *
     * The listing guesses from the file name, which fails once the name has
     * been stripped or damaged. This reads the type the container stores.
     */
    probeKind: (payload) => invoke('media:probeKind', payload),
    /**
     * Whether the open stream is a 360°/VR recording, how it is laid out, and
     * which direction it asks to be opened at.
     *
     * `spherical` is null for an ordinary flat video; otherwise it carries
     * `projection` (`equirect`/`cubemap`), `stereo` (`sbs`/`tb`), the `eye` to
     * show, and the `pose` the stitcher wrote (heading, pitch, roll).
     */
    spherical: (id) => invoke('media:spherical', id),
  },

  /** Subtitle containers are read as text on the main side and returned decoded. */
  subtitles: {
    read: (payload) => invoke('subtitles:read', payload),
  },

  /** The `.lrc` next to the playing track, found and decoded in the main process. */
  lyrics: {
    read: (payload) => invoke('lyrics:read', payload),
  },

  /**
   * Caches: decrypted previews, signed URLs, decrypt blocks, plus the encrypted
   * preview cache on disk. Clearing is always safe — the worst case is that the
   * next tile is pulled and decrypted again.
   */
  cache: {
    stats: () => invoke('cache:stats'),
    /** target: previews | links | blocks | sessions | all */
    clear: (target) => invoke('cache:clear', { target }),
  },

  files: {
    // Electron 32 removed `File.path`; this is the supported replacement and it
    // only exists inside the preload, so it has to be bridged explicitly.
    pathForFile: (file) => {
      try {
        return webUtils.getPathForFile(file)
      } catch {
        return ''
      }
    },
  },
})
