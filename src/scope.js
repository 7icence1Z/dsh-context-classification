/**
 * Agent scope: who is creating a card, and who may read it.
 *
 * A subagent runs in its own session, so by default its cards and its parent's
 * cards live in different stores and the two cannot see each other. That is the
 * safe default — a research subagent should not be able to hide text inside the
 * main agent's window — but it is not always what a user wants: a chain of
 * subagents reading the same tool output should be able to share one index.
 *
 * The session header carries the facts (`delegationDepth`, `parentSession`); the
 * only thing missing is a way to walk from a grandchild to the root without the
 * harness handing us other sessions. So each session records its own parent once,
 * and the family is resolved by following that record.
 *
 * @module dsh-context-classification/scope
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { writeAtomic } from './store.js'

/** Directory inside the store root that holds the parent map. */
export const LINEAGE_DIR = 'lineage'

/** Depth cap, so a corrupt map cannot spin forever. */
const MAX_DEPTH = 16

/**
 * Read what the session header says about delegation.
 * @param {object} session live session.
 * @returns {{ parent: string | undefined, depth: number, isSubagent: boolean }} scope facts.
 */
export function sessionScope(session) {
  const header = session?.header ?? {}
  const parent = typeof header.parentSession === 'string' && header.parentSession !== ''
    ? header.parentSession
    : undefined
  const depth = Number.isSafeInteger(header.delegationDepth) && header.delegationDepth >= 0
    ? header.delegationDepth
    : (parent === undefined ? 0 : 1)
  return { parent, depth, isSubagent: parent !== undefined || depth > 0 }
}

/** Path of one session's lineage record. */
function lineagePath(storeRoot, sessionId) {
  return join(storeRoot, LINEAGE_DIR, `${String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_')}.json`)
}

/**
 * Remember this session's parent, so a descendant can find the root later.
 * @param {string} storeRoot store root directory.
 * @param {object} session live session.
 * @returns {{ parent: string | undefined, depth: number }} what was recorded.
 */
export function recordLineage(storeRoot, session) {
  const { parent, depth } = sessionScope(session)
  const path = lineagePath(storeRoot, session.id)
  const record = { sessionId: String(session.id), parent: parent ?? null, depth }
  if (existsSync(path)) {
    try {
      const existing = JSON.parse(readFileSync(path, 'utf8'))
      if (existing.parent === record.parent && existing.depth === record.depth) return { parent, depth }
    } catch {
      // A corrupt record is simply replaced.
    }
  }
  mkdirSync(join(storeRoot, LINEAGE_DIR), { recursive: true })
  writeAtomic(path, record)
  return { parent, depth }
}

/**
 * Follow the parent map up to the top of the delegation tree.
 * @param {string} storeRoot store root directory.
 * @param {object} session live session.
 * @returns {string} the root session id (the session itself when it has no parent).
 */
export function familyRoot(storeRoot, session) {
  recordLineage(storeRoot, session)
  let id = String(session.id)
  const seen = new Set([id])
  for (let step = 0; step < MAX_DEPTH; step++) {
    const path = lineagePath(storeRoot, id)
    if (!existsSync(path)) return id
    let record
    try {
      record = JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      return id
    }
    const parent = typeof record?.parent === 'string' && record.parent !== '' ? record.parent : null
    if (parent === null || seen.has(parent)) return id
    id = parent
    seen.add(id)
  }
  return id
}

/**
 * The store key a session should read and write through.
 *
 * `none` keeps every session separate (default); `family` shares one index across
 * a delegation tree, keyed by its root.
 *
 * @param {string} storeRoot store root directory.
 * @param {object} session live session.
 * @param {Record<string, unknown>} policy effective policy values.
 * @returns {string} store session key.
 */
export function storeKeyFor(storeRoot, session, policy) {
  const scope = policy?.['sharing.scope'] ?? 'none'
  if (scope !== 'family') {
    recordLineage(storeRoot, session)
    return String(session.id)
  }
  return familyRoot(storeRoot, session)
}
