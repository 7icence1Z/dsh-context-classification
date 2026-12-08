/**
 * L1 anchors: keep the person's own words reachable after a summary replaces
 * them.
 *
 * Compaction is the one loss this plugin cannot undo by rewriting a tool result:
 * the checkpoint message is produced by the harness, and the turns it absorbed
 * leave the surface. What is still possible is to make the loss *reversible*:
 *
 * 1. Archive every L1 message verbatim while it is still on the surface.
 * 2. When a checkpoint appears, append one line naming the archived ids that the
 *    checkpoint absorbed. The model can then read any of them back with
 *    `context_recall` instead of trusting only the summary's paraphrase.
 *
 * The checkpoint text itself is never changed — the anchor is appended after it,
 * marked, and idempotent, so a summary stays a summary and the addition is
 * visible, small, and attributable.
 *
 * @module dsh-context-classification/anchors
 */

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
    if (store.readLocal(sessionId, id) !== null) continue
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
 * Append the anchor line to every checkpoint that does not carry one yet.
 * @param {object} session live session.
 * @param {import('./store.js').OriginalStore} store originals store.
 * @param {ReturnType<import('./config.js').resolveConfig>} config resolved config.
 * @returns {{ seq: number, ids: string[] }[]} anchors added by this call.
 */
export function anchorSummaries(session, store, config, key = String(session.id)) {
  const sessionId = String(key)
  const messages = surfaceMessages(session)
  const onSurface = new Set(messages.map(found => cardId(found.seq, 'u')))
  const archived = store
    .ids(sessionId)
    .filter(id => /^u\d+$/.test(id))
    .sort((left, right) => Number(left.slice(1)) - Number(right.slice(1)))
  if (archived.length === 0) return []

  const anchored = []
  for (const found of messages) {
    if (found.sourceKind !== 'compact-checkpoint') continue
    if (found.text.includes(ANCHOR_MARK)) continue
    const ids = archived
      .filter(id => !onSurface.has(id) && Number(id.slice(1)) < found.seq)
      .slice(-config.l1AnchorMaxIds)
    if (ids.length === 0) continue
    const line = `${ANCHOR_MARK} ${ids.length} earlier user message(s) are archived verbatim — `
      + `read any with context_recall {"id": "<id>"}: ${ids.join(', ')}`
    const rich = Array.isArray(found.event.data?.content)
      ? found.event.data.content.filter(block => block?.type !== 'text')
      : []
    session.append(
      'user/message',
      {
        ...found.event.data,
        // The anchor is appended long after the compaction transaction closed, so
        // it must not keep the checkpoint source: the session format only accepts
        // a `compact-checkpoint` message inside its own compaction/start..end
        // window, and a late copy makes the whole log unloadable
        // ("compaction checkpoint has no matching compaction/start").
        source: { kind: 'user' },
        content: [{ type: 'text', text: `${found.text}\n\n${line}` }, ...rich],
      },
      { surfaceOp: { op: 'replace', startSeq: found.seq, endSeq: found.seq }, sourceEventSeqs: [found.seq] },
    )
    anchored.push({ seq: found.seq, ids })
  }
  return anchored
}
