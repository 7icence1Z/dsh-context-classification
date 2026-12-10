/**
 * L1 anchors: keep the person's own words reachable after a summary replaces
 * them.
 *
 * Compaction is the one loss this plugin cannot undo by rewriting a tool result:
 * the checkpoint message is produced by the harness, and the turns it absorbed
 * leave the surface. What is still possible is to make the loss *reversible*:
 * archive every L1 message verbatim while it is still on the surface, so a later
 * `context_recall` can hand the original text back by id.
 *
 * The checkpoint itself is never rewritten (see {@link anchorSummaries}): the
 * harness owns that node's identity, and a late copy outside the compaction
 * bracket both duplicates its text in the log and destroys the identity the
 * session format and clients key on.
 *
 * @module dsh-context-classification/anchors
 */

import { familyRoot } from './scope.js'
import { cardId } from './cards.js'
import { codePointLength, lineCount, textOf } from './text.js'

/** Marker that makes the anchor findable and keeps it from being added twice. */
export const ANCHOR_MARK = '[cc-l1-anchor]'

/**
 * Read the surface `user/message` nodes.
 * @param {object} session live session.
 * @returns {{ seq: number, event: object, text: string, sourceKind: string | undefined }[]} messages.
 */
function surfaceMessages(session) {
  const found = []
  const nodes = Array.isArray(session?.surface?.nodes) ? [...session.surface.nodes] : []
  for (const seq of nodes) {
    let event
    try {
      event = session.eventAt(seq)
    } catch {
      continue
    }
    if (event?.type !== 'user/message') continue
    let message
    try {
      message = session.deriveEventMessage(event)
    } catch {
      continue
    }
    if (message === null || message === undefined || message.role !== 'user') continue
    const text = textOf(message.content)
    if (text.trim() === '') continue
    found.push({ seq, event, text, sourceKind: message.source?.kind })
  }
  return found
}

/**
 * Write every L1 message currently on the surface to the originals store.
 *
 * Runs before the elision pass, so by the time compaction removes a turn its
 * text is already on disk. Anything the harness wrote (`runtime-context`,
 * `compact-checkpoint`, `skill-catalog`, …) is not the person's intent and is
 * left alone.
 *
 * @param {object} session live session.
 * @param {import('./store.js').OriginalStore} store originals store.
 * @param {{ now?: () => number }} [clock] time source, injectable for tests.
 * @returns {string[]} ids archived by this call.
 */
export function archiveIntent(session, store, clock = { now: () => Date.now() }, key = String(session.id)) {
  const sessionId = String(key)
  const archived = []
  for (const found of surfaceMessages(session)) {
    // An anchored summary copy carries the person's lane text plus the archive
    // line; archiving it again would store a summary as if it were their words.
    if (String(found.text ?? '').includes(ANCHOR_MARK)) continue
    if (found.sourceKind !== undefined && found.sourceKind !== 'user') continue
    const id = cardId(found.seq, 'u')
    if (store.hasLocal(sessionId, id)) continue
    store.save({
      id,
      sessionId,
      seq: found.seq,
      kind: 'user',
      callId: '',
      tool: '',
      turn: found.event.data?.turn ?? null,
      step: found.event.data?.step ?? null,
      chars: codePointLength(found.text),
      lines: lineCount(found.text),
      at: clock.now(),
      text: found.text,
    })
    archived.push(id)
  }
  return archived
}

/**
 * Compaction checkpoints are reported, never rewritten.
 *
 * A settled checkpoint is a *replacement* event owned by the
 * `compaction/start..end` bracket that produced it: `dsh-session-format` only
 * admits a `compact-checkpoint` replacement while that bracket is open, and
 * `dsh-client-ui-chat` identifies checkpoints through
 * `isCompactionCheckpoint` (replacement + `source.kind === 'compact-checkpoint'`).
 * The previous implementation appended a second, user-source replacement of the
 * same node: the log kept the whole checkpoint twice and the surface lost the
 * only node downstream checkpoint consumers recognise. The identity cannot be
 * given back later — a checkpoint replacement outside its bracket is invalid —
 * so the only safe behaviour is to leave the harness's own node alone.
 *
 * Archiving is unaffected: {@link archiveIntent} stores every pre-compaction L1
 * message verbatim, and its id is still reachable through `context_recall`.
 *
 * @param {object} session live session (read for compatibility; never written).
 * @param {import('./store.js').OriginalStore} store originals store.
 * @param {ReturnType<import('./config.js').resolveConfig>} config resolved config.
 * @returns {{ seq: number, ids: string[] }[]} always empty: no surface event is
 *   appended for a checkpoint.
 */
export function anchorSummaries(session, store, config, key = String(session.id)) {
  void session
  void store
  void config
  void key
  return []
}
