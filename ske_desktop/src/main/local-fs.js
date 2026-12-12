/**
 * Local library: real file-system browsing with decrypted names.
 *
 * Uses plain `fs` rather than the browser's File System Access API. On desktop
 * that API is a downgrade — it needs re-authorisation across restarts and gives
 * no stable path. Here a directory is just a path the user picked once.
 *
 * The local password is independent of any cloud profile, matching the Android
 * client: someone who only has local files never has to configure AList.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { t } from './i18n.js'
import { sealSecret, unsealSecret } from './storage.js'
import {
  checkName,
  decryptStoredName,
  deriveNameKey,
  encryptName,
  isEncryptedName,
  tryDecryptName,
} from './ske-names.js'

const VIDEO = new Set([
  'mp4', 'm4v', 'mkv', 'mov', 'avi', 'webm', 'ts', 'm2ts', 'flv', 'wmv', 'mpg', 'mpeg', '3gp',
])
const AUDIO = new Set([
  'mp3', 'flac', 'm4a', 'aac', 'wav', 'ogg', 'opus', 'wma', 'ape', 'alac',
])
const IMAGE = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'avif', 'heic', 'heif'])

const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })

/** Windows compares paths case-insensitively; a literal compare is a trap there. */
function samePath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** Config ids only ever need to be unique inside this file. */
function newId() {
  return crypto.randomBytes(6).toString('base64url')
}

function kindOf(name, ext) {
  const lower = ext || name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  if (VIDEO.has(lower)) return 'video'
  if (AUDIO.has(lower)) return 'audio'
  if (IMAGE.has(lower)) return 'image'
  return 'other'
}

export class LocalLibrary {
  /**
   * @param {object} [options]
   * @param {object[]} [options.libraries] Configured folders, an earlier run's list.
   * @param {string} [options.activeId] Which of them was open last.
   * @param {(libraries: object[], activeId: string) => void} [options.onLibrariesChange]
   *   Persists the list; the caller owns the settings write.
   */
  constructor({ libraries = [], activeId = '', onLibrariesChange = null } = {}) {
    this.root = ''
    this.password = ''
    this.nameKey = null
    /**
     * One config per folder: its own directory and its own password.
     *
     * A library is not a single disk — someone may keep containers in a folder
     * on C:, another on D:, each with a different password. This is the local
     * counterpart of a cloud profile, and `activeId` is the one being browsed.
     */
    this.libraries = Array.isArray(libraries) ? libraries : []
    this.activeId = activeId || ''
    this.onLibrariesChange = onLibrariesChange
    // plainPath -> absolute path. Same reason as the cloud service: a folder on
    // disk is a bare token while a file is `token.ske`, so re-encrypting a plain
    // path cannot reconstruct an existing path on its own.
    this.pathIndex = new Map()

    const active = this.libraries.find((item) => item.id === this.activeId)
    if (!active && this.libraries.length) this.activeId = this.libraries[0].id
    this.setRoot(active?.root || this.libraries[0]?.root || '')
  }

  /**
   * Adopt the saved configs once settings have actually been read.
   *
   * This service is constructed before `storage.load()` runs, so the constructor
   * cannot see them. Seeding here is what stops a fresh process from saving its
   * empty list over the user's configs on the first change.
   */
  hydrate({ libraries = [], activeId = '' } = {}) {
    // Secrets come from the settings file, which an older build or a hand edit
    // may have written without them.
    this.libraries = (Array.isArray(libraries) ? libraries : []).map((item) => ({
      ...item,
      secrets: item.secrets || {},
    }))
    this.activeId = activeId || ''
    const active = this.libraries.find((item) => item.id === this.activeId)
    if (!active) this.activeId = this.libraries[0]?.id || ''
    const root = this.libraries.find((item) => item.id === this.activeId)?.root || ''
    this.setRoot(root)
    return this.status()
  }

  /** Remember the local password for this session (never persisted to disk). */
  unlock(password) {
    if (!password) throw new Error(t('errors.passwordEmpty'))
    this.password = password
    this.nameKey = deriveNameKey(password)
    return { unlocked: true }
  }

  /**
   * Open the active config with its remembered password.
   *
   * Called once the app is ready rather than from the constructor: safeStorage
   * cannot unseal anything before that, and a config the user chose to remember
   * should not ask again just because the app restarted.
   */
  restore() {
    const active = this.libraries.find((item) => item.id === this.activeId)
    const password = unsealSecret(active?.secrets?.password)
    if (password) this.unlock(password)
    return this.status()
  }

  lock() {
    this.password = ''
    this.nameKey = null
    this.pathIndex.clear()
    // The config stays selected: unlocking again should land back in the folder
    // the user was browsing, not at an empty picker.
    return { unlocked: false }
  }

  get unlocked() {
    return !!this.nameKey
  }

  /** Activate one folder; the caller has usually just selected its config. */
  setRoot(dir) {
    this.root = dir ? path.resolve(dir) : ''
    this.pathIndex.clear()
    return { root: this.root }
  }

  status() {
    return {
      unlocked: this.unlocked,
      root: this.root,
      activeId: this.activeId,
      libraries: this.libraries.map((item) => ({
        id: item.id,
        name: item.name || '',
        root: item.root || '',
        remember: !!item.remember,
        hasPassword: !!item.secrets?.password,
        // The keychain may be unavailable; the card says so rather than
        // implying the password is properly protected.
        insecure: !!item.secrets?.password?.insecure,
      })),
    }
  }

  /**
   * Create or update a config from the profiles page.
   *
   * Editing keeps the id, so a config stays selected while its name, folder or
   * password changes. Without an id this is a new config, and a folder that
   * already has one is refused rather than silently rewriting its password.
   */
  saveLibrary({ id = '', name = '', root = '', password = '', remember = true } = {}) {
    if (!root) throw new Error(t('errors.noRoot'))
    const dir = path.resolve(String(root))

    let library = null
    if (id) {
      library = this.libraries.find((item) => item.id === id)
      if (!library) throw new Error(t('errors.libraryMissing'))
    }

    // A folder is one config: neither a second row for it nor moving another
    // config onto it is allowed.
    if (this.libraries.some((item) => item !== library && samePath(item.root, dir))) {
      throw new Error(t('errors.libraryDuplicate'))
    }

    if (!library) {
      library = { id: newId(), secrets: {} }
      this.libraries.push(library)
    }

    library.root = dir
    library.name = String(name || '').trim() || path.basename(dir) || dir
    library.remember = remember !== false
    if (password) {
      // Opening it now is not a promise to store it: that is the checkbox.
      if (library.remember) library.secrets.password = sealSecret(password)
      else delete library.secrets.password
    } else if (!library.remember) {
      // Turning "remember" off drops the stored secret even without a new one.
      delete library.secrets.password
    }

    // Only the config being browsed may touch the session password: it is a
    // single key, and handing it another folder's password would decrypt nothing.
    if (!this.activeId || library.id === this.activeId) {
      this.activeId = library.id
      this.setRoot(dir)
      if (password) {
        this.password = password
        this.nameKey = deriveNameKey(password)
      }
    }

    this.#save()
    return this.status()
  }

  /**
   * Switch to another config.
   *
   * A remembered password opens it straight away; one the user chose not to
   * store leaves the session locked, and the page asks for it.
   */
  selectLibrary(id) {
    const library = this.libraries.find((item) => item.id === id)
    if (!library) throw new Error(t('errors.libraryMissing'))

    this.activeId = library.id
    this.setRoot(library.root)
    const password = unsealSecret(library.secrets?.password)
    if (password) this.unlock(password)
    else {
      this.password = ''
      this.nameKey = null
    }

    this.#save()
    return this.status()
  }

  /** Forget a config. Files on disk are untouched; only the list changes. */
  removeLibrary(id) {
    const before = this.libraries.length
    this.libraries = this.libraries.filter((item) => item.id !== id)
    if (this.libraries.length === before) return this.status()

    if (this.activeId === id) {
      const next = this.libraries[0] || null
      this.activeId = next?.id || ''
      this.setRoot(next?.root || '')
      // The session key belonged to the deleted config: opening another folder
      // with it would decrypt nothing, so fall back to its remembered password
      // or ask again.
      const password = unsealSecret(next?.secrets?.password)
      if (password) this.unlock(password)
      else {
        this.password = ''
        this.nameKey = null
      }
    }
    this.#save()
    return this.status()
  }

  /**
   * Open the folder a `.ske` came from, adding it as a config the first time.
   *
   * Its password was typed in the opener window, so it is used for this session
   * only: a double-click is not the place to decide to remember one.
   */
  openRoot(dir) {
    const root = path.resolve(String(dir))
    const library = this.libraries.find((item) => samePath(item.root, root))
    if (library) {
      this.activeId = library.id
      this.setRoot(library.root)
      this.#save()
      return this.status()
    }

    // The folder of a double-clicked container joins the list, but nothing is
    // remembered for it: the password typed in the opener lives for this session.
    const created = {
      id: newId(),
      root,
      name: path.basename(root) || root,
      remember: false,
      secrets: {},
    }
    this.libraries.push(created)
    this.activeId = created.id
    this.setRoot(root)
    this.#save()
    return this.status()
  }

  #save() {
    this.onLibrariesChange?.(
      this.libraries.map((item) => ({ ...item })),
      this.activeId,
    )
  }

  /**
   * Absolute path for a *display* path.
   *
   * Display paths are plaintext; the tree on disk is encrypted per component.
   * The index wins when the entry came from a listing (it also covers plain,
   * unencrypted files a user dropped in by hand); otherwise each component is
   * encrypted, which is exactly how the writer laid the tree out.
   */
  resolveInside(relPath = '/') {
    if (!this.root) throw new Error(t('errors.noRoot'))

    const parts = String(relPath).replace(/\\/g, '/').split('/').filter(Boolean)
    // Reject traversal segments outright rather than normalising them away.
    if (parts.some((part) => part === '..' || part === '.')) {
      throw new Error(t('errors.illegalPath'))
    }

    const key = `/${parts.join('/')}`
    const indexed = this.pathIndex.get(key)
    if (indexed) return indexed

    if (!parts.length) return this.root

    const encrypted = parts.map((part) => encryptName(part, this.nameKey))
    const absolute = path.resolve(this.root, ...encrypted)
    if (absolute !== this.root && !absolute.startsWith(this.root + path.sep)) {
      throw new Error(t('errors.illegalPath'))
    }
    return absolute
  }

  /**
   * List a directory with decrypted names.
   *
   * Folders are stored as bare tokens, files as `token.ske`. Anything that does
   * not decrypt is shown as-is with a marker, so a wrong password is visible
   * instead of producing an empty-looking folder.
   */
  async list(relPath = '/') {
    if (!this.unlocked) throw new Error(t('errors.localLocked'))
    const absolute = this.resolveInside(relPath)
    const dirents = await fsp.readdir(absolute, { withFileTypes: true })

    const entries = []
    for (const dirent of dirents) {
      const full = path.join(absolute, dirent.name)
      let size = 0
      if (dirent.isFile()) {
        const stat = await fsp.stat(full).catch(() => null)
        size = stat?.size || 0
      }

      let name = dirent.name
      let decrypted = false
      try {
        name = decryptStoredName(dirent.name, this.nameKey)
        decrypted = true
      } catch {
        // Not encrypted, or a different password.
      }

      // The `.ske` marker lives on the stored name; a decrypted name never
      // keeps it. Folders are bare tokens, so decrypting is their only marker.
      const isSke = isEncryptedName(dirent.name)
      const plain = `/${[...String(relPath).split('/').filter(Boolean), name].join('/')}`
      this.pathIndex.set(plain, full)

      entries.push({
        name,
        storedName: dirent.name,
        isDir: dirent.isDirectory(),
        size,
        locked: !dirent.isDirectory() && isSke && !decrypted,
        encrypted: decrypted || isSke,
        kind: dirent.isDirectory() ? 'dir' : kindOf(name, ''),
        path: plain,
      })
    }

    entries.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
      return collator.compare(a.name, b.name)
    })

    return {
      path: `/${String(relPath).split('/').filter(Boolean).join('/')}`,
      root: this.root,
      entries,
      total: entries.length,
    }
  }

  /** Drop plain→absolute mappings for a subtree a write just invalidated. */
  #forget(plainPath) {
    const prefix = `${plainPath}/`
    for (const key of [...this.pathIndex.keys()]) {
      if (key === plainPath || key.startsWith(prefix)) this.pathIndex.delete(key)
    }
  }

  /** Create a folder inside `relDir`; `encrypt` turns its name into a token too. */
  async makeDir(relDir, name, { encrypt = true } = {}) {
    if (!this.unlocked) throw new Error(t('errors.localLocked'))
    const dir = this.resolveInside(relDir)
    const trimmed = checkName(name, t('errors.labelFolder'))
    const storedName = encrypt ? encryptName(trimmed, this.nameKey) : trimmed
    try {
      await fsp.mkdir(path.join(dir, storedName))
    } catch (err) {
      if (err.code === 'EEXIST') throw new Error(t('errors.folderExists'))
      throw err
    }
    return { name: trimmed, storedName }
  }

  /**
   * Where a write of `relPath` must land, and what that write replaces.
   *
   * The stored name is a fresh token for the plaintext name, so an older
   * container under a different token — or a plain file somebody dropped in by
   * hand — would survive as a second row with the *same* display name. The
   * caller removes `replace` before encrypting, which keeps every name unique.
   */
  async writeTarget(relPath) {
    if (!this.unlocked) throw new Error(t('errors.localLocked'))
    const parts = String(relPath).replace(/\\/g, '/').split('/').filter(Boolean)
    const name = checkName(parts.pop(), t('errors.labelName'))
    const dirRel = parts.length ? `/${parts.join('/')}` : '/'

    const absolute = path.join(this.resolveInside(dirRel), `${encryptName(name, this.nameKey)}.ske`)
    const existing = await this.#entry(relPath)
    const replace = existing && !samePath(existing.absolute, absolute) ? existing.absolute : ''

    // The container this write produces is now the truth for that name.
    this.pathIndex.set(`/${[...parts, name].join('/')}`, absolute)
    // `existed` decides 201 or 204 at the WebDAV layer: a replace is not a create.
    return { absolute, name, replace, existed: !!existing }
  }

  /**
   * Move or rename an entry, keeping it as encrypted (or plain) as it was.
   *
   * Same rule as the cloud library: a plain file must not gain an encrypted
   * name, and a container must keep its `.ske` marker.
   */
  async move(relPath, destDirRel, newName) {
    if (!this.unlocked) throw new Error(t('errors.localLocked'))
    const absolute = this.resolveInside(relPath)
    if (absolute === this.root) throw new Error(t('errors.illegalPath'))
    const trimmed = checkName(newName, t('errors.labelName'))

    const storedName = path.basename(absolute)
    const container = isEncryptedName(storedName)
    const encrypted = container || tryDecryptName(storedName, this.nameKey) !== null
    const nextName = encrypted
      ? `${encryptName(trimmed, this.nameKey)}${container ? '.ske' : ''}`
      : trimmed

    const target = path.join(this.resolveInside(destDirRel), nextName)
    // `fs.rename` replaces silently on POSIX; refuse instead of losing a file.
    if (!samePath(target, absolute)) {
      const taken = await fsp.access(target).then(
        () => true,
        () => false,
      )
      if (taken) throw new Error(t('errors.entryExists'))
    }

    await fsp.rename(absolute, target)
    this.#forget(relPath)
    this.#forget(`/${[...String(destDirRel).split('/').filter(Boolean), trimmed].join('/')}`)
    return { name: trimmed, storedName: nextName }
  }

  /** Rename in place: the same rule, one folder. */
  async rename(relPath, newName) {
    return this.move(relPath, path.posix.dirname(String(relPath).replace(/\\/g, '/')), newName)
  }

  /** Resolve a plaintext path that may not exist; null when it does not. */
  async #entry(relPath) {
    try {
      const absolute = this.resolveInside(relPath)
      return { absolute, stat: await fsp.stat(absolute) }
    } catch (err) {
      if (err?.code === 'ENOENT') return null
      throw err
    }
  }

  /** Delete an entry from disk. There is no trash, so the UI confirms first. */
  async remove(relPath) {
    if (!this.unlocked) throw new Error(t('errors.localLocked'))
    const absolute = this.resolveInside(relPath)
    // `resolveInside` already rejects traversal; this only protects the root.
    if (absolute === this.root) throw new Error(t('errors.cannotDeleteRoot'))

    await fsp.rm(absolute, { recursive: true, force: false })
    this.#forget(relPath)
    return { removed: true }
  }

  /**
   * Whether a display path exists right now.
   *
   * A cold index cannot answer for a file it never listed, so a caller that
   * needs certainty lists the parent first — the WebDAV gateway does exactly
   * that before a write or a delete.
   */
  async exists(relPath) {
    return (await this.#entry(relPath)) !== null
  }

  /** Absolute path of a listed file, for the media registry. */
  filePath(relPath) {
    return this.resolveInside(relPath)
  }

  /** Output path for encrypting a file that lives at `relPath`. */
  siblingOutputPath(relPath) {
    const absolute = this.resolveInside(relPath)
    return path.join(path.dirname(absolute), `${encryptName(path.basename(absolute), this.nameKey)}.ske`)
  }
}
