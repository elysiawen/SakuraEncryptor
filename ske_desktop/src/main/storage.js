/**
 * Encrypted-at-rest storage for cloud profiles and app settings.
 *
 * Two separate concerns, deliberately:
 *
 *  - the `profiles` table holds cloud profiles. Server, username and base path
 *    are plaintext (they are not secrets and the UI needs them before unlock);
 *    the two passwords are sealed with the OS keychain via `safeStorage`, which
 *    is the desktop equivalent of Android's Keystore, and what is stored is the
 *    sealed record itself — only `safeStorage` may interpret it.
 *  - the `settings` table holds UI preferences. Nothing secret there, so it
 *    stays readable — that keeps a corrupt keychain from bricking the app's
 *    layout.
 *
 * Each change is one transaction (see `db.js`), so a crash mid-save cannot leave
 * half a vault behind, which would lose every profile at once.
 */
import { safeStorage } from 'electron'
import crypto from 'node:crypto'
import { transaction } from './db.js'
import { t } from './i18n.js'

export const DEFAULT_SETTINGS = {
  theme: 'dark',
  /**
   * Interface language: `auto` follows the OS, otherwise a concrete locale.
   * Only main can resolve `auto` (it alone can read `app.getLocale()`), so this
   * value is stored as the user's *choice* and never rewritten to a code.
   */
  language: 'auto',
  // Only previews reach the disk, and only encrypted. Decrypted blocks stay in
  // memory with a fixed bound, so they have no setting on purpose.
  cache: {
    thumbEnabled: true,
    thumbLimitMB: 128,
  },
  playback: {
    seekStep: 5,
    volume: 1,
    /**
     * Muted is stored next to the level rather than as a level of zero, so
     * muting and coming back does not lose the volume the viewer had set.
     */
    muted: false,
    autoPlayNext: true,
    /** Empty means "find mpv/VLC/PotPlayer yourself", which is the usual case. */
    externalPlayer: '',
  },
  encrypt: {
    outputDir: '',
    /**
     * Skip the pre-encryption streamability probe.
     *
     * Off by default: the check is what catches a file that will not play, and
     * a user who never sees it cannot know to turn it on. It is a preference
     * rather than a per-drop checkbox because the reason to skip is stable —
     * encrypting for local storage, or a folder of files already known good —
     * and re-deciding on every drop is noise.
     */
    skipStreamCheck: false,
  },
  download: {
    /** Empty means "ask every time": there is no sane cross-platform default. */
    dir: '',
  },
  /**
   * Where the workbench decrypts to. Separate from `encrypt.outputDir`: the two
   * flows rarely point at the same folder, and sharing one made switching
   * modes silently move the other one's destination.
   */
  decrypt: {
    outputDir: '',
  },
  /**
   * The local library's configs: one folder each, with its own sealed password.
   * A user may keep containers in more than one place, and each may be locked
   * with a different password, so the list is the library.
   */
  local: {
    libraries: [],
    activeId: '',
  },
  window: {
    width: 1440,
    height: 900,
    maximized: false,
    /** Closing the window keeps the app alive in the tray when true. */
    closeToTray: false,
  },
  /**
   * The optional AList / OpenList server run on this machine.
   *
   * `enabled` means "start it with the app", not "throw its data away": turning
   * it off keeps the download and the database so switching it back on is
   * instant. `version` follows upstream's latest unless the user pins a tag.
   */
  embedded: {
    enabled: false,
    backend: 'openlist',
    port: 5244,
    version: 'latest',
    mirror: '',
    /** Recorded by the embedded service: the tag that last started cleanly. */
    installedTag: '',
  },
  /**
   * The drive-mapped view of the libraries.
   *
   * Both values are persisted so a mapped network drive survives a restart: a
   * port that changes every launch would break the mapping, and a token that
   * changes would break the URL. `port: 0` means "pick a free one now and keep
   * it", which is how the first launch fills this in.
   *
   * The token is sealed like a profile password — it is the only credential in
   * front of a whole library over loopback.
   *
   * `accounts` replaced the single `token`: one share per entry, each with its
   * own token, credentials and target (see `webdav.js`). Both secrets are
   * sealed — a mapped drive has to survive a restart, which means the password
   * is kept rather than minted per launch. `token` stays as the legacy field a
   * pre-accounts build wrote; it is read once and then migrated into an
   * account.
   *
   * `seeded` marks that the account list has been written at least once, so an
   * empty list means "the user removed every account" instead of "first run,
   * mint the default share".
   */
  webdav: {
    /**
     * Whether the listener runs at all.
     *
     * Mounting is a feature, not a law: someone who copies files out once a
     * month should not keep a port open the rest of it. Off means no listener
     * and no port, while the shares stay configured for the next time it is
     * switched on.
     */
    enabled: true,
    port: 0,
    token: null,
    accounts: [],
    seeded: false,
  },
}

/** Defaults underneath whatever the user has already chosen, section by section. */
function mergeSettings(stored) {
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    cache: { ...DEFAULT_SETTINGS.cache, ...(stored.cache || {}) },
    playback: { ...DEFAULT_SETTINGS.playback, ...(stored.playback || {}) },
    encrypt: { ...DEFAULT_SETTINGS.encrypt, ...(stored.encrypt || {}) },
    download: { ...DEFAULT_SETTINGS.download, ...(stored.download || {}) },
    decrypt: { ...DEFAULT_SETTINGS.decrypt, ...(stored.decrypt || {}) },
    local: {
      ...DEFAULT_SETTINGS.local,
      ...(stored.local || {}),
      libraries: Array.isArray(stored.local?.libraries) ? stored.local.libraries : [],
    },
    window: { ...DEFAULT_SETTINGS.window, ...(stored.window || {}) },
    embedded: { ...DEFAULT_SETTINGS.embedded, ...(stored.embedded || {}) },
    webdav: { ...DEFAULT_SETTINGS.webdav, ...(stored.webdav || {}) },
  }
}

/** One profile as a row of `profiles`, secrets included. */
function profileRow(profile, position) {
  return [
    profile.id,
    profile.name || '',
    profile.provider === 'openlist' ? 'openlist' : 'alist',
    profile.server || '',
    profile.username || '',
    profile.basePath || '',
    profile.remember ? 1 : 0,
    profile.embedded ? 1 : 0,
    profile.secrets?.password ? JSON.stringify(profile.secrets.password) : null,
    profile.secrets?.skePassword ? JSON.stringify(profile.secrets.skePassword) : null,
    position,
  ]
}

function profileFromRow(row) {
  const secrets = {}
  for (const [column, key] of [
    [row.password, 'password'],
    [row.ske_password, 'skePassword'],
  ]) {
    if (!column) continue
    try {
      secrets[key] = JSON.parse(column)
    } catch (err) {
      console.error(`[storage] cannot read the ${key} of ${row.id}:`, err.message)
    }
  }
  return {
    id: row.id,
    name: row.name,
    provider: row.provider,
    server: row.server,
    username: row.username,
    basePath: row.base_path,
    remember: row.remember === 1,
    embedded: row.embedded === 1,
    secrets,
  }
}

/** Seal a secret with the OS keychain. Returns null for an empty value. */
export function sealSecret(plain) {
  if (!plain) return null
  if (safeStorage.isEncryptionAvailable()) {
    return { enc: safeStorage.encryptString(plain).toString('base64') }
  }
  // Linux without a keyring (or a headless session): keep the feature usable
  // instead of refusing to save, but mark it so the UI can warn honestly.
  return { plain: Buffer.from(plain, 'utf8').toString('base64'), insecure: true }
}

export function unsealSecret(record) {
  if (!record) return ''
  try {
    if (record.enc) return safeStorage.decryptString(Buffer.from(record.enc, 'base64'))
    if (record.plain) return Buffer.from(record.plain, 'base64').toString('utf8')
  } catch (err) {
    console.error('[storage] cannot unseal secret:', err.message)
  }
  return ''
}

function newId() {
  return crypto.randomBytes(8).toString('hex')
}

/** Strip sealed material before anything crosses IPC into the renderer. */
function publicProfile(profile) {
  if (!profile) return null
  return {
    id: profile.id,
    name: profile.name,
    provider: profile.provider === 'openlist' ? 'openlist' : 'alist',
    server: profile.server || '',
    username: profile.username || '',
    basePath: profile.basePath || '',
    remember: !!profile.remember,
    hasPassword: !!profile.secrets?.password,
    hasSkePassword: !!profile.secrets?.skePassword,
    insecure: !!(profile.secrets?.password?.insecure || profile.secrets?.skePassword?.insecure),
    /** True for the profile that belongs to the built-in server. */
    embedded: !!profile.embedded,
  }
}

export class Storage {
  constructor({ db } = {}) {
    if (!db) throw new Error('Storage needs a database')
    this.db = db
    this.vault = { profiles: [], activeId: null }
    this.settings = structuredClone(DEFAULT_SETTINGS)
    this.loaded = false
  }

  async load() {
    this.#readVault()
    this.#readSettings()
    this.loaded = true
    return this
  }

  #readVault() {
    const rows = this.db.prepare('SELECT * FROM profiles ORDER BY position').all()
    const active = this.db.prepare('SELECT value FROM app_state WHERE key = ?').get('activeId')
    this.vault = {
      profiles: rows.map(profileFromRow),
      activeId: active?.value ?? null,
    }
  }

  #readSettings() {
    const stored = {}
    for (const row of this.db.prepare('SELECT key, value FROM settings').all()) {
      try {
        stored[row.key] = JSON.parse(row.value)
      } catch (err) {
        console.error(`[storage] cannot read the ${row.key} settings:`, err.message)
      }
    }
    this.settings = mergeSettings(stored)
  }

  async saveVault() {
    this.#writeVault()
  }

  #writeVault() {
    transaction(this.db, () => {
      // Rewritten whole: a vault is a handful of rows, and replacing them is one
      // statement instead of a diff that has to track deletes and reordering.
      this.db.exec('DELETE FROM profiles')
      const insert = this.db.prepare(
        `INSERT INTO profiles
           (id, name, provider, server, username, base_path, remember, embedded,
            password, ske_password, position)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      this.vault.profiles.forEach((profile, position) => {
        insert.run(...profileRow(profile, position))
      })
      this.db
        .prepare(
          `INSERT INTO app_state (key, value) VALUES (?, ?)
           ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
        )
        .run('activeId', this.vault.activeId ?? null)
    })
  }

  async saveSettings() {
    this.#writeSettings()
  }

  #writeSettings() {
    transaction(this.db, () => {
      this.db.exec('DELETE FROM settings')
      const insert = this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
      for (const key of Object.keys(DEFAULT_SETTINGS)) {
        insert.run(key, JSON.stringify(this.settings[key]))
      }
    })
  }

  // --- profiles ------------------------------------------------------------

  listProfiles() {
    return {
      profiles: this.vault.profiles.map(publicProfile),
      activeId: this.vault.activeId,
    }
  }

  /** Secrets for internal use (connecting to AList, unlocking media). */
  getSecrets(id) {
    const profile = this.vault.profiles.find((p) => p.id === id)
    if (!profile) return null
    return {
      password: unsealSecret(profile.secrets?.password),
      skePassword: unsealSecret(profile.secrets?.skePassword),
    }
  }

  async saveProfile(input) {
    const name = String(input?.name || '').trim()
    const server = String(input?.server || '').trim().replace(/\/+$/, '')
    if (!name) throw new Error(t('errors.profileNameEmpty'))
    if (!server) throw new Error(t('errors.serverEmpty'))

    const existing = input.id ? this.vault.profiles.find((p) => p.id === input.id) : null
    const profile = existing || {
      id: newId(),
      secrets: {},
    }

    profile.name = name
    // Older profiles have no provider: they were all AList.
    profile.provider = input.provider === 'openlist' ? 'openlist' : 'alist'
    profile.server = server
    profile.username = String(input.username || '')
    profile.basePath = String(input.basePath || '')
    profile.remember = input.remember !== false
    // Only the embedded service sets this, and it must survive an edit from the
    // profile dialog — an edited embedded profile is still the embedded one.
    if (input.embedded !== undefined) profile.embedded = !!input.embedded
    else if (existing?.embedded) profile.embedded = true
    profile.secrets = profile.secrets || {}

    // An empty password field means "keep what is stored": the dialog never
    // shows existing passwords, so blank cannot be distinguished from "clear".
    if (typeof input.password === 'string' && input.password.length > 0) {
      profile.secrets.password = sealSecret(input.password)
    }
    if (typeof input.skePassword === 'string' && input.skePassword.length > 0) {
      profile.secrets.skePassword = sealSecret(input.skePassword)
    }
    if (input.clearPassword) delete profile.secrets.password
    if (input.clearSkePassword) delete profile.secrets.skePassword

    if (!existing) this.vault.profiles.push(profile)
    if (!this.vault.activeId) this.vault.activeId = profile.id

    await this.saveVault()
    return publicProfile(profile)
  }

  async deleteProfile(id) {
    const before = this.vault.profiles.length
    this.vault.profiles = this.vault.profiles.filter((p) => p.id !== id)
    if (this.vault.profiles.length === before) return false
    if (this.vault.activeId === id) {
      this.vault.activeId = this.vault.profiles[0]?.id ?? null
    }
    await this.saveVault()
    return true
  }

  async setActiveProfile(id) {
    if (id && !this.vault.profiles.some((p) => p.id === id)) {
      throw new Error(t('errors.profileMissing'))
    }
    this.vault.activeId = id || null
    await this.saveVault()
    return this.vault.activeId
  }

  /**
   * Create or refresh the profile that points at the built-in server.
   *
   * It is identified by the `embedded` flag rather than by its address, because
   * the port can change between runs. Only the login credentials are written
   * here: the media password still comes from the user, exactly as it does for
   * a remote profile.
   */
  async ensureEmbeddedProfile({ backend, server, username, password, activate = true }) {
    let profile = this.vault.profiles.find((p) => p.embedded)
    if (!profile) {
      profile = { id: newId(), secrets: {}, embedded: true, basePath: '', remember: true }
      this.vault.profiles.push(profile)
    }
    profile.name = t('embedded.defaultProfileName')
    profile.provider = backend === 'openlist' ? 'openlist' : 'alist'
    profile.server = String(server || '').replace(/\/+$/, '')
    profile.username = String(username || '')
    profile.embedded = true
    if (password) profile.secrets.password = sealSecret(password)
    if (activate) this.vault.activeId = profile.id
    await this.saveVault()
    return publicProfile(profile)
  }

  // --- settings ------------------------------------------------------------

  patchSettings(patch = {}) {
    for (const [key, value] of Object.entries(patch)) {
      if (!(key in DEFAULT_SETTINGS)) continue
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        this.settings[key] = { ...this.settings[key], ...value }
      } else {
        this.settings[key] = value
      }
    }
    return this.saveSettings().then(() => this.settings)
  }
}
