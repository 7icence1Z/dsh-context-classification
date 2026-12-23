/**
 * Durable store for elided originals.
 *
 * The session log keeps the original tool result too, but replay never puts it
 * back in front of the model and a compaction summary can shadow it. Writing
 * the text here means the evidence survives what the surface lost.
 *
 * Layout: `<root>/<sessionId>/<id>.json`, one file per card, written atomically
 * (temp file + rename) so a crash cannot leave a half record that recall would
 * happily return.
 *
 * @module dsh-context-classification/store
 */

import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { archiveStatus, textDigest } from './integrity.js'
import { randomUUID } from 'node:crypto'

/** How many sessions keep a metadata snapshot warm before LRU eviction. */
const META_CACHE_SESSIONS = 32

/** How long a warm snapshot is trusted before file signatures are rechecked. */
const META_CACHE_TTL_MS = 500

/** A stat-only signature: enough to notice a rewritten file without reading it. */
function signatureOf(stat) {
  return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
}

/**
 * Reduce a parsed record to the small scalars the ledger and inventory report.
 *
 * The big `text` field is deliberately dropped: it is read once to parse the
 * record and then left to the garbage collector, never retained in memory.
 *
 * @param {unknown} parsed parsed JSON value.
 * @param {string} name file name inside the session directory.
 * @returns {{ row: object, countsInventory: boolean, inventoryChars: number } | null} metadata.
 */
function metadataOf(parsed, name) {
  if (parsed === null) return null
  const isObject = typeof parsed === 'object'
  const record = isObject ? parsed : {}
  const fallbackId = name.slice(0, -'.json'.length)
  return {
    row: {
      id: String(record.id ?? fallbackId),
      kind: typeof record.kind === 'string' ? record.kind : 'tool',
      tool: typeof record.tool === 'string' ? record.tool : '',
      chars: Number(record.chars ?? 0),
      cardChars: Number(record.cardChars ?? 0),
      at: Number(record.at ?? 0),
    },
    countsInventory: isObject,
    inventoryChars: typeof record.chars === 'number' ? record.chars : 0,
  }
}

/**
 * Default originals directory under the harness home.
 * @returns {string} absolute directory.
 */
export function defaultStoreRoot() {
  const home = process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'storages', 'context-classification', 'originals')
}

/**
 * Make a session id safe as one path segment.
 * @param {string} sessionId raw session id.
 * @returns {string} safe segment.
 */
function safeSegment(sessionId) {
  const cleaned = String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_')
  return cleaned === '' ? '_' : cleaned.slice(0, 120)
}

/** One on-disk originals store. */
export class OriginalStore {
  /**
   * @param {string} root absolute originals directory.
   * @param {{ io?: { readFileSync?: Function, readdirSync?: Function, statSync?: Function, existsSync?: Function }, clock?: () => number, metaTtlMs?: number, metaCacheLimit?: number, family?: string | null }} [deps]
   *   optional test seams: `io` overrides the read-only filesystem calls whose
   *   count a test may want to observe, `clock` drives cache expiry, and the
   *   two limits size the metadata cache. `family` is the sharing key that a
   *   record must carry before another session may read it.
   */
  constructor(root, deps = {}) {
    if (typeof root !== 'string' || root === '') throw new Error('context-classification: store root must be a non-empty path')
    this.root = root
    /**
     * Sharing key written into every new record. A read from a foreign session
     * is allowed only when the record carries this exact key, so the default
     * (null) keeps one project's originals out of another project's recall.
     * @type {string | null}
     */
    this.family = typeof deps.family === 'string' && deps.family !== '' ? deps.family : null
    const io = deps.io ?? {}
    this.io = {
      readFileSync: io.readFileSync ?? readFileSync,
      readdirSync: io.readdirSync ?? readdirSync,
      statSync: io.statSync ?? statSync,
      existsSync: io.existsSync ?? existsSync,
    }
    this.clock = typeof deps.clock === 'function' ? deps.clock : () => Date.now()
    this.metaTtlMs = Number.isFinite(deps.metaTtlMs) ? deps.metaTtlMs : META_CACHE_TTL_MS
    this.metaCacheLimit = Number.isInteger(deps.metaCacheLimit) && deps.metaCacheLimit > 0
      ? deps.metaCacheLimit
      : META_CACHE_SESSIONS
    /**
     * Warm metadata by session id, in LRU order (oldest first). Each entry holds
     * only small scalars, never a record's `text`.
     * @type {Map<string, object>}
     */
    this._sessions = new Map()
  }

  /** Create the root eagerly so a broken path fails at activation, not mid-turn. */
  ensure() {
    mkdirSync(this.root, { recursive: true })
    return this
  }

  /**
   * Whether one original is already stored, without reading or parsing it.
   *
   * The pre-step archive check runs for every user message on every step, and
   * the record it tests may be megabytes: existence is all that question needs.
   * A damaged file counts as present, matching the store's "first write wins,
   * never overwrite" rule.
   *
   * @param {string} sessionId owning session.
   * @param {string} id card id.
   * @returns {boolean} true when the record path exists.
   */
  has(sessionId, id) {
    return this.io.existsSync(this.pathFor(sessionId, id))
  }

  /** Alias for callers whose reading benefits from the explicit suffix. */
  hasLocal(sessionId, id) {
    return this.has(sessionId, id)
  }

  /**
   * Warm metadata snapshot for one session, refreshed by directory mtime with a
   * short TTL fallback for in-place rewrites. Touches the LRU order.
   * @param {string} sessionId owning session.
   * @returns {object} snapshot.
   */
  _refresh(sessionId) {
    const dir = join(this.root, safeSegment(sessionId))
    const now = this.clock()
    const cached = this._sessions.get(sessionId)
    if (cached !== undefined && cached.dir === dir) {
      const dirMtimeMs = this._dirMtime(dir)
      if (dirMtimeMs === cached.dirMtimeMs && now - cached.checkedAt < this.metaTtlMs) {
        return this._touch(cached)
      }
      return this._rescan(cached, now)
    }
    const empty = {
      sessionId,
      dir,
      names: [],
      files: new Map(),
      dirMtimeMs: null,
      checkedAt: now,
    }
    return this._rescan(empty, now)
  }

  /**
   * Re-list the directory and re-stat its files, reusing every entry whose
   * signature still matches. Only new, rewritten, or previously unreadable
   * files are read again.
   * @param {object} session snapshot to refresh.
   * @param {number} now current clock value.
   * @returns {object} refreshed snapshot.
   */
  _rescan(session, now) {
    const previous = session.files
    let names
    try {
      names = this.io.readdirSync(session.dir)
    } catch {
      names = []
    }
    const files = new Map()
    for (const name of names) {
      const entry = this._readEntry(previous, session.dir, name, session.sessionId)
      if (entry !== null) files.set(name, entry)
    }
    session.names = names
    session.files = files
    session.dirMtimeMs = this._dirMtime(session.dir)
    session.checkedAt = now
    return this._touch(session)
  }

  /**
   * Metadata for one file, reusing the previous entry when the stat signature
   * is unchanged. Corrupt or half-written JSON is cached as "no metadata" so a
   * broken file is not reparsed every step, yet a rewrite changes the
   * signature and gets picked up.
   * @param {Map<string, object>} previous old entries.
   * @param {string} dir session directory.
   * @param {string} name file name.
   * @returns {{ sig: string, meta: object | null } | null} entry, or null when gone.
   */
  _readEntry(previous, dir, name, ownerSessionId) {
    const file = join(dir, name)
    let stat
    try {
      stat = this.io.statSync(file)
    } catch {
      return null
    }
    if (!stat.isFile()) return null
    const sig = signatureOf(stat)
    const known = previous.get(name)
    if (known !== undefined && known.sig === sig) return known
    let raw
    try {
      raw = this.io.readFileSync(file, 'utf8')
    } catch {
      return { sig, meta: null }
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      return { sig, meta: null }
    }
    // Directory names are sanitized path segments. A collision such as
    // `a/b` and `a_b` must not leak even metadata through ledger/inventory.
    if (!belongsToSession(parsed, ownerSessionId)) return { sig, meta: null }
    return { sig, meta: metadataOf(parsed, name) }
  }

  /** Directory mtime, or null when the directory does not exist. */
  _dirMtime(dir) {
    try {
      return this.io.statSync(dir).mtimeMs
    } catch {
      return null
    }
  }

  /**
   * Record a just-written file in the already-warm snapshot, if there is one.
   * A cold session is left cold: its next reader pays one scan, not an extra
   * read on the write path.
   * @param {string} sessionId owning session.
   * @param {string} name file name.
   * @param {object} record written record.
   * @returns {void}
   */
  _remember(sessionId, name, record) {
    const session = this._sessions.get(sessionId)
    if (session === undefined) return
    const file = join(session.dir, name)
    let stat
    try {
      stat = this.io.statSync(file)
    } catch {
      this._sessions.delete(sessionId)
      return
    }
    session.files.set(name, { sig: signatureOf(stat), meta: metadataOf(record, name) })
    if (!session.names.includes(name)) session.names.push(name)
    session.dirMtimeMs = this._dirMtime(session.dir)
    session.checkedAt = this.clock()
    this._touch(session)
  }

  /** Drop pruned files from the warm snapshot. */
  _forget(dir, names) {
    const gone = new Set(names)
    for (const session of this._sessions.values()) {
      if (session.dir !== dir) continue
      for (const name of names) session.files.delete(name)
      session.names = session.names.filter(name => !gone.has(name))
      session.dirMtimeMs = this._dirMtime(dir)
      session.checkedAt = this.clock()
    }
  }

  /** Move one snapshot to the newest LRU position, evicting the oldest. */
  _touch(session) {
    this._sessions.delete(session.sessionId)
    this._sessions.set(session.sessionId, session)
    while (this._sessions.size > this.metaCacheLimit) {
      const oldest = this._sessions.keys().next().value
      this._sessions.delete(oldest)
    }
    return session
  }

  /**
   * @param {string} sessionId owning session.
   * @param {string} id card id.
   * @returns {string} record path.
   */
  pathFor(sessionId, id) {
    return join(this.root, safeSegment(sessionId), `${safeSegment(id)}.json`)
  }

  /**
   * Write one original. Idempotent: an existing record wins, because the first
   * write is the authoritative pre-rewrite text.
   * @param {object} record { id, sessionId, seq, callId, tool, turn, step, chars, lines, at, text }.
   * @returns {{ path: string, written: boolean }} outcome.
   */
  save(record) {
    const target = this.pathFor(record.sessionId, record.id)
    if (this.io.existsSync(target)) return { path: target, written: false }
    const stored = { ...record, textSha256: textDigest(record.text) }
    if (this.family !== null) stored.family = this.family
    writeAtomic(target, stored)
    this._remember(record.sessionId, basename(target), record)
    return { path: target, written: true }
  }

  /**
   * Read one original from the owning session first, then — only when the
   * caller names a sharing family — from a session whose record carries that
   * same family key.
   *
   * The old version scanned every session directory unconditionally, so a card
   * id guessed or leaked from one project (`r7`, `r12`) could pull another
   * project's command output into the window. Isolation is the default now;
   * sharing has to be asked for and recorded at write time.
   *
   * @param {string} sessionId preferred session.
   * @param {string} id card id.
   * @param {{ family?: string | null }} [options] sharing key to honour.
   * @returns {{ record: object, path: string, crossSession: string | null } | null} the record.
   */
  load(sessionId, id, options = {}) {
    const preferred = this.pathFor(sessionId, id)
    const local = readRecord(preferred, this.io.readFileSync)
    if (local !== null) {
      // safeSegment is intentionally conservative, so distinct raw session ids
      // can map to one directory (for example "a/b" and "a_b"). Never let a
      // colliding path turn a local lookup into a cross-session read.
      if (!belongsToSession(local, sessionId)) {
        return { record: null, path: preferred, crossSession: null, integrity: 'invalid' }
      }
      return { record: local, path: preferred, crossSession: null, integrity: archiveStatus(local, id, sessionId) }
    }
    // A broken local file must not silently select another session's same-numbered card.
    if (this.io.existsSync(preferred)) return { record: null, path: preferred, crossSession: null, integrity: 'invalid' }
    const family = typeof options.family === 'string' && options.family !== '' ? options.family : null
    if (family === null) return null
    let entries
    try {
      entries = this.io.readdirSync(this.root, { withFileTypes: true })
    } catch {
      return null
    }
    const want = `${safeSegment(id)}.json`
    const own = safeSegment(sessionId)
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === own) continue
      const candidate = join(this.root, entry.name, want)
      const record = readRecord(candidate, this.io.readFileSync)
      if (record !== null && record.family === family && safeSegment(record.sessionId) === entry.name) {
        return { record, path: candidate, crossSession: entry.name, integrity: archiveStatus(record, id, record.sessionId) }
      }
    }
    return null
  }

  /**
   * Read one original from the owning session only, without the cross-session
   * fallback, so callers can distinguish "stored here" from "inherited".
   * @param {string} sessionId owning session.
   * @param {string} id card id.
   * @returns {object | null} the record.
   */
  readLocal(sessionId, id) {
    const record = readRecord(this.pathFor(sessionId, id), this.io.readFileSync)
    return record !== null && belongsToSession(record, sessionId) ? record : null
  }

  /**
   * Merge metadata into an existing record without touching its text.
   *
   * Used to record supersession links: the original text is immutable, but the
   * lane's version edge (`supersededBy`, `scope`, …) is added later, when the
   * user contradicts themselves.
   *
   * @param {string} sessionId owning session.
   * @param {string} id card id.
   * @param {Record<string, unknown>} patch fields merged into `record.supersede`.
   * @returns {{ record: object | null, updated: boolean }} outcome.
   */
  mark(sessionId, id, patch) {
    const existing = this.readLocal(sessionId, id)
    if (existing === null) return { record: null, updated: false }
    const merged = {
      ...existing,
      supersede: { ...(existing.supersede ?? {}), ...patch },
    }
    writeAtomic(this.pathFor(sessionId, id), merged)
    this._remember(sessionId, `${safeSegment(id)}.json`, merged)
    return { record: merged, updated: true }
  }

  /**
   * List the ids stored for one session.
   * @param {string} sessionId owning session.
   * @returns {string[]} ids, without the `.json` suffix.
   */
  ids(sessionId) {
    let names
    try {
      names = readdirSync(join(this.root, safeSegment(sessionId)))
    } catch {
      return []
    }
    return names.filter(name => name.endsWith('.json')).map(name => name.slice(0, -'.json'.length))
  }

  /**
   * Read one stored original's metadata without its text.
   *
   * Used by the card ledger: a card's value is that its text is *not* loaded, so
   * the inventory must not pay for it either.
   *
   * @param {string} sessionId owning session.
   * @param {number} [limit] how many records to read; the newest come first.
   * @returns {{ id: string, kind: string, tool: string, chars: number, cardChars: number, at: number }[]} rows.
   */
  ledger(sessionId, limit = 200) {
    const session = this._refresh(sessionId)
    const rows = []
    for (const name of session.names.slice(-limit)) {
      const entry = session.files.get(name)
      if (entry === undefined || entry.meta === null) continue
      rows.push({ ...entry.meta.row })
    }
    return rows.sort((left, right) => right.at - left.at)
  }

  /**
   * Count and total the originals stored for one session.
   * @param {string} sessionId owning session.
   * @returns {{ count: number, chars: number }} inventory.
   */
  inventory(sessionId) {
    const session = this._refresh(sessionId)
    let count = 0
    let chars = 0
    for (const name of session.names) {
      if (!name.endsWith('.json')) continue
      const entry = session.files.get(name)
      if (entry === undefined || entry.meta === null || !entry.meta.countsInventory) continue
      count++
      chars += entry.meta.inventoryChars
    }
    return { count, chars }
  }

  /**
   * Delete stored originals older than a cutoff.
   * @param {number} maxAgeMs maximum age in milliseconds.
   * @returns {number} number of deleted records.
   */
  prune(maxAgeMs) {
    const cutoff = this.clock() - maxAgeMs
    let removed = 0
    let entries
    try {
      entries = this.io.readdirSync(this.root, { withFileTypes: true })
    } catch {
      return 0
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const dir = join(this.root, entry.name)
      let names
      try {
        names = this.io.readdirSync(dir)
      } catch {
        continue
      }
      const dead = []
      for (const name of names) {
        if (!name.endsWith('.json')) continue
        const file = join(dir, name)
        try {
          if (this.io.statSync(file).mtimeMs < cutoff) {
            rmSync(file, { force: true })
            dead.push(name)
            removed++
          }
        } catch {
          // A racing writer or a vanished file is not an error for a pruner.
        }
      }
      if (dead.length > 0) this._forget(dir, dead)
    }
    return removed
  }
}

/**
 * Write one JSON file atomically: a crash mid-write leaves either the previous
 * file or the new one, never a truncated record that recall would return.
 * @param {string} target absolute file path.
 * @param {object} value record to persist.
 * @returns {void}
 */
export function writeAtomic(target, value) {
  const dir = dirname(target)
  mkdirSync(dir, { recursive: true })
  // A process-wide temp name races when two sessions write in one process.
  // Keep the rename atomic, but make each staging file unique.
  const temp = join(dir, `.${basename(target)}.${process.pid}.${randomUUID()}.tmp`)
  writeFileSync(temp, JSON.stringify(value), 'utf8')
  renameSync(temp, target)
}

function belongsToSession(record, sessionId) {
  // Archives written by this plugin carry sessionId. Treat an absent field as a
  // legacy record for compatibility, but reject an explicit mismatch.
  return typeof record?.sessionId !== 'string' || record.sessionId === String(sessionId)
}

function readRecord(file, reader = readFileSync) {
  let raw
  try {
    raw = reader(file, 'utf8')
  } catch {
    return null
  }
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}
