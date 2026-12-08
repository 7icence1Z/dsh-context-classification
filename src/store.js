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
import { join } from 'node:path'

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
    const dir = join(this.root, safeSegment(record.sessionId))
    mkdirSync(dir, { recursive: true })
    const temp = join(dir, `.${safeSegment(record.id)}.${process.pid}.tmp`)
    writeFileSync(temp, JSON.stringify(record), 'utf8')
    renameSync(temp, target)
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
