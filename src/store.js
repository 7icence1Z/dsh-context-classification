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
   */
  constructor(root) {
    if (typeof root !== 'string' || root === '') throw new Error('context-classification: store root must be a non-empty path')
    this.root = root
  }

  /** Create the root eagerly so a broken path fails at activation, not mid-turn. */
  ensure() {
    mkdirSync(this.root, { recursive: true })
    return this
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
    if (existsSync(target)) return { path: target, written: false }
    writeAtomic(target, record)
    return { path: target, written: true }
  }

  /**
   * Read one original from the owning session first, then from any session.
   * The fallback covers forked sessions, which inherit card text but not the
   * parent's directory name.
   * @param {string} sessionId preferred session.
   * @param {string} id card id.
   * @returns {{ record: object, path: string, crossSession: string | null } | null} the record.
   */
  load(sessionId, id) {
    const preferred = this.pathFor(sessionId, id)
    const local = readRecord(preferred)
    if (local !== null) return { record: local, path: preferred, crossSession: null }
    let entries
    try {
      entries = readdirSync(this.root, { withFileTypes: true })
    } catch {
      return null
    }
    const want = `${safeSegment(id)}.json`
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const candidate = join(this.root, entry.name, want)
      const record = readRecord(candidate)
      if (record !== null) return { record, path: candidate, crossSession: entry.name }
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
    return readRecord(this.pathFor(sessionId, id))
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
    const dir = join(this.root, safeSegment(sessionId))
    let names
    try {
      names = readdirSync(dir)
    } catch {
      return []
    }
    const rows = []
    for (const name of names.slice(-limit)) {
      try {
        const record = JSON.parse(readFileSync(join(dir, name), 'utf8'))
        rows.push({
          id: String(record.id ?? name.slice(0, -'.json'.length)),
          kind: typeof record.kind === 'string' ? record.kind : 'tool',
          tool: typeof record.tool === 'string' ? record.tool : '',
          chars: Number(record.chars ?? 0),
          cardChars: Number(record.cardChars ?? 0),
          at: Number(record.at ?? 0),
        })
      } catch {
        // A half-written record is not worth reporting; the next write fixes it.
      }
    }
    return rows.sort((left, right) => right.at - left.at)
  }

  /**
   * Count and total the originals stored for one session.
   * @param {string} sessionId owning session.
   * @returns {{ count: number, chars: number }} inventory.
   */
  inventory(sessionId) {
    const dir = join(this.root, safeSegment(sessionId))
    let names
    try {
      names = readdirSync(dir)
    } catch {
      return { count: 0, chars: 0 }
    }
    let count = 0
    let chars = 0
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const record = readRecord(join(dir, name))
      if (record === null) continue
      count++
      chars += typeof record.chars === 'number' ? record.chars : 0
    }
    return { count, chars }
  }

  /**
   * Delete stored originals older than a cutoff.
   * @param {number} maxAgeMs maximum age in milliseconds.
   * @returns {number} number of deleted records.
   */
  prune(maxAgeMs) {
    const cutoff = Date.now() - maxAgeMs
    let removed = 0
    let entries
    try {
      entries = readdirSync(this.root, { withFileTypes: true })
    } catch {
      return 0
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const dir = join(this.root, entry.name)
      let names
      try {
        names = readdirSync(dir)
      } catch {
        continue
      }
      for (const name of names) {
        if (!name.endsWith('.json')) continue
        const file = join(dir, name)
        try {
          if (statSync(file).mtimeMs < cutoff) {
            rmSync(file, { force: true })
            removed++
          }
        } catch {
          // A racing writer or a vanished file is not an error for a pruner.
        }
      }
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
  const temp = join(dir, `.${basename(target)}.${process.pid}.tmp`)
  writeFileSync(temp, JSON.stringify(value), 'utf8')
  renameSync(temp, target)
}

function readRecord(file) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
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
