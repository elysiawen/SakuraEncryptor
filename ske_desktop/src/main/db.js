/**
 * The one file the app remembers things in.
 *
 * Five JSON files used to hold five unrelated facts — the vault, the settings,
 * the launch lock, finished transfers, in-flight uploads — each written with its
 * own temp-file-and-rename dance and each with its own way of coping with a
 * half-written file. A single SQLite database replaces all of it: one
 * connection, real transactions, and a file that cannot end up as a truncated
 * document when the power goes out mid-save.
 *
 * `node:sqlite` is why there is no native module in `package.json`. It ships
 * inside Electron's own Node (22.22 as of Electron 39), so the database engine
 * is the same build on every platform and nothing has to be rebuilt against
 * Electron's ABI.
 */
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/**
 * Schema version, kept in SQLite's own `user_version` header field.
 *
 * A new version means a new step appended to `MIGRATIONS` — an applied step is
 * never edited, because it has already run on somebody's machine.
 */
const SCHEMA_VERSION = 1

/**
 * Version 1.
 *
 * `settings` keeps one row per section rather than one per setting: sections are
 * heterogeneous trees (`webdav.accounts` is a list of objects) and the UI
 * patches whole sections, so a flat key/value table would only be flattened on
 * write and rebuilt on every read.
 *
 * `transfers` and `pending_uploads` keep the record whole in a single column.
 * Those records are view models the queues build and the transfers page renders
 * verbatim, and the two transfer kinds do not even share a field list — columns
 * would be a second definition of that shape, drifting from the first. Only the
 * identity and the sort key become columns, which is all the database has to
 * reason about.
 */
const SCHEMA = `
CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE profiles (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  provider     TEXT NOT NULL,
  server       TEXT NOT NULL,
  username     TEXT NOT NULL DEFAULT '',
  base_path    TEXT NOT NULL DEFAULT '',
  remember     INTEGER NOT NULL DEFAULT 0,
  embedded     INTEGER NOT NULL DEFAULT 0,
  -- The sealed secrets exactly as \`safeStorage\` produced them; only it may
  -- interpret them, so they are stored and handed back as opaque text.
  password     TEXT,
  ske_password TEXT,
  position     INTEGER NOT NULL
);

CREATE TABLE app_state (
  key   TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE security (
  id     INTEGER PRIMARY KEY CHECK (id = 1),
  record TEXT NOT NULL
);

CREATE TABLE transfers (
  kind        TEXT    NOT NULL,
  id          TEXT    NOT NULL,
  finished_at INTEGER NOT NULL DEFAULT 0,
  record      TEXT    NOT NULL,
  PRIMARY KEY (kind, id)
);

CREATE INDEX transfers_recent ON transfers (finished_at DESC);

CREATE TABLE pending_uploads (
  id         TEXT    PRIMARY KEY,
  updated_at INTEGER NOT NULL DEFAULT 0,
  record     TEXT    NOT NULL
);
`

const MIGRATIONS = [
  (db) => db.exec(SCHEMA),
]

function connect(filePath) {
  const db = new DatabaseSync(filePath)
  db.exec('PRAGMA busy_timeout = 3000')
  return db
}

/**
 * Open the file and check it is intact.
 *
 * A damaged file is not worth failing a launch over — it is moved aside and the
 * app starts from empty, the same bargain the JSON readers made. `null` means
 * "unusable", and the caller has already been told why.
 */
function openIntact(filePath) {
  let db = null
  try {
    db = connect(filePath)
    const row = db.prepare('PRAGMA integrity_check').get()
    if (row?.integrity_check === 'ok') return db
    console.error(`[db] ${filePath} is damaged; starting from an empty one`)
  } catch (err) {
    console.error(`[db] cannot open ${filePath}:`, err.message)
  }
  db?.close()
  return null
}

/**
 * Move a damaged database aside.
 *
 * The WAL and shared-memory files go with it: leaving them next to a fresh
 * `ske.db` would let SQLite replay pages that belong to the broken one, which
 * turns "start over" into "corrupt again". Kept for support rather than
 * deleted, the same way the JSON readers did it.
 */
function quarantine(filePath) {
  const stamp = `${filePath}.corrupt-${Date.now()}`
  for (const suffix of ['', '-wal', '-shm']) {
    const from = `${filePath}${suffix}`
    if (!fs.existsSync(from)) continue
    try {
      fs.renameSync(from, `${stamp}${suffix}`)
    } catch (err) {
      console.error(`[db] cannot move ${from} aside:`, err.message)
    }
  }
}

function migrate(db) {
  const current = db.prepare('PRAGMA user_version').get().user_version
  if (current >= SCHEMA_VERSION) return
  db.exec('BEGIN')
  try {
    for (let version = current; version < SCHEMA_VERSION; version += 1) {
      MIGRATIONS[version](db)
    }
    // `PRAGMA` cannot take a bound parameter, and this value is a literal here.
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

/**
 * Open (and if needed create) the database.
 *
 * @param {string} filePath absolute path to `ske.db`
 * @returns {import('node:sqlite').DatabaseSync}
 */
export function openDatabase(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })

  let db = openIntact(filePath)
  if (!db) {
    quarantine(filePath)
    db = connect(filePath)
  }

  // WAL with `synchronous = FULL`: the row that matters most is the one written
  // an instant before the app goes down, so a commit has to survive the crash
  // that follows it. The whole file is a few hundred rows, so the extra fsync
  // costs nothing measurable.
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = FULL')
  // Free pages are overwritten instead of being left readable: the vault and the
  // launch lock live here, and "I deleted that profile" should mean its sealed
  // password is gone from the disk too.
  db.exec('PRAGMA secure_delete = ON')

  migrate(db)
  return db
}

/**
 * Run `fn` inside a transaction.
 *
 * Every writer here changes several rows for one user action (a profile and its
 * two secrets, a whole history) and a half-applied change is worse than a failed
 * one, so the commit is per action rather than per statement.
 */
export function transaction(db, fn) {
  db.exec('BEGIN')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (err) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // A failed rollback means the transaction is already gone; the original
      // error is the one worth reporting.
    }
    throw err
  }
}
