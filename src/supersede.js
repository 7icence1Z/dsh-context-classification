/**
 * Supersession: record that a later message overrides an earlier one.
 *
 * Same lane, different time — "you can do this" then "never do that". The
 * window keeps both, in order, so the model always reads the newer statement
 * last; what it cannot see is *which earlier statement is dead*. This module
 * leaves a tombstone in place of the dead one:
 *
 * - `superseded` — the whole statement is void (scope empty);
 * - `narrowed` — only part of it is void (scope non-empty);
 *
 * and it never deletes anything: the original is written to the store first and
 * stays recallable through the same `context_recall` path as a tool card.
 *
 * Two invariants matter more than the feature:
 *
 * 1. **Scope decides the relation, not the caller.** A non-empty `scope` can
 *    only be recorded as `narrowed`, because "tests are fine" narrowed by "only
 *    tests" is still in force everywhere else.
 * 2. **A live instruction is never tombstoned.** The target must already have
 *    been answered (an assistant message or a tool result after it), otherwise
 *    the agent has not had a chance to act on it and hiding it would silently
 *    retract an instruction.
 *
 * Ordering is never touched: the tombstone stays in its original position, so
 * the arc (allow → forbid → allow again) survives compression.
 *
 * @module dsh-context-classification/supersede
 */

import { familyRoot } from './scope.js'
import { PREFIX_BY_TYPE, buildTombstoneCard, cardId, gist, isCardText, parseCardId } from './cards.js'
import { codePointLength, textOf } from './text.js'

/** Node types that may carry a tombstone. Tool output has its own card path. */
const SUPERSEDABLE = new Set(['user/message', 'assistant/message'])

/**
 * Message shape of one surface event.
 *
 * `user/message` carries the message as its payload; every other surface event
 * nests it under `message`.
 * @param {object} event surface event.
 * @returns {object | undefined} the message.
 */
function messageOf(event) {
  if (event === null || typeof event !== 'object') return undefined
  if (event.type === 'user/message') return event.data
  return event.data?.message
}

/**
 * Build the replacement payload for one type, changing only `content`.
 * @param {object} event shadowed event.
 * @param {object[]} content replacement content blocks.
 * @returns {object} payload for `session.append`.
 */
function replacementData(event, content) {
  if (event.type === 'user/message') return { ...event.data, content }
  return { ...event.data, message: { ...event.data.message, content } }
}

/**
 * Find one surface node by seq.
 * @param {object} session live session.
 * @param {number} seq target seq.
 * @returns {{ index: number, event: object } | undefined} node location.
 */
function nodeAt(session, seq) {
  const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : []
  const index = nodes.indexOf(seq)
  if (index < 0) return undefined
  let event
  try {
    event = session.eventAt(seq)
  } catch {
    return undefined
  }
  if (event === null || event === undefined) return undefined
  return { index, event }
}

/**
 * Whether the agent has produced output after the target, i.e. the target was
 * actually delivered as a live instruction rather than queued this step.
 * @param {object} session live session.
 * @param {number} afterSeq target seq.
 * @returns {boolean} true when the target has been answered.
 */
function answeredAfter(session, afterSeq) {
  const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : []
  for (const seq of nodes) {
    if (seq <= afterSeq) continue
    let event
    try {
      event = session.eventAt(seq)
    } catch {
      continue
    }
    if (event?.type === 'assistant/message' || event?.type === 'tool/result') return true
  }
  return false
}

/**
 * Find the node that now carries the card for `seq`.
 *
 * Once a node is tombstoned its surface seq advances, so a second call with the
 * id printed on the card (`u12`) no longer matches `surface.nodes`. The card
 * text is the durable handle: match its numeric suffix.
 *
 * @param {object} session live session.
 * @param {number} seq original seq named by the card id.
 * @returns {{ index: number, event: object } | undefined} node location.
 */
function nodeByCardId(session, seq) {
  const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : []
  for (const [index, node] of nodes.entries()) {
    let event
    try {
      event = session.eventAt(node)
    } catch {
      continue
    }
    const text = textOf(messageOf(event)?.content)
    if (!isCardText(text)) continue
    const match = /^\[cc-card [a-z]?(\d{1,12})/i.exec(text)
    if (match !== null && Number(match[1]) === seq) return { index, event }
  }
  return undefined
}

/**
 * Record one supersession and leave a tombstone on the surface.
 *
 * @param {object} session live session whose surface is rewritten.
 * @param {ReturnType<import('./config.js').resolveConfig>} config resolved config.
 * @param {import('./store.js').OriginalStore} store originals store.
 * @param {{ id: string, by: string, scope?: string, reason?: string }} request caller request.
 * @param {{ now?: () => number }} [clock] time source, injectable for tests.
 * @returns {object} outcome: `{ ok, id, by, kind, chars, saved, alreadyDone, note }`.
 */
export function supersede(session, config, store, request, clock = { now: () => Date.now() }) {
  const id = typeof request?.id === 'string' ? request.id.trim() : ''
  const by = typeof request?.by === 'string' ? request.by.trim() : ''
  const refuse = note => ({ ok: false, id, by, note })

  if (!config.enabled) return refuse('rewriting is disabled (`enabled: false`); nothing was changed')
  const targetSeq = parseCardId(id)
  if (targetSeq === undefined) return refuse('`id` must be a node id such as "u12" (lane prefix plus surface seq)')
  const bySeq = parseCardId(by)
  if (bySeq === undefined) return refuse('`by` must be the id of the message that overrides it, such as "u31"')

  const target = nodeAt(session, targetSeq) ?? nodeByCardId(session, targetSeq)
  if (target === undefined) {
    return refuse(`no surface node at seq ${targetSeq}; it may already have been compacted away`)
  }
  // The superseder must still be a plain message: quoting a card proves nothing.
  const byNode = nodeAt(session, bySeq)
  if (byNode === undefined) return refuse(`no surface node at seq ${bySeq} (it may have been carded; quote a message that is still in force)`)
  if (bySeq <= targetSeq) return refuse('`by` must be a later message than the one it supersedes')
  if (!SUPERSEDABLE.has(target.event.type)) {
    return refuse(`only user and assistant messages can be tombstoned; seq ${targetSeq} is ${target.event.type}`)
  }
  const targetMessage = messageOf(target.event)
  if (targetMessage === undefined) return refuse(`seq ${targetSeq} carries no message`)
  const sourceKind = targetMessage.source?.kind
  if (target.event.type === 'user/message' && sourceKind !== undefined && sourceKind !== 'user') {
    return refuse(`seq ${targetSeq} is harness-owned (source.kind = ${sourceKind}); summaries and checkpoints are not superseded by this plugin`)
  }

  const byMessage = messageOf(byNode.event)
  const byText = textOf(byMessage?.content)
  if (byText.trim() === '') return refuse(`seq ${bySeq} has no text to quote as the statement now in force`)

  // Only a later statement by the same speaker can retract an earlier one. An
  // assistant reply superseding a user instruction would let a prompt-injected
  // turn delete a constraint the person actually set ("never push"), and the
  // tombstone is what the model would then read in its place.
  if (target.event.type === 'user/message' && byNode.event.type !== 'user/message') {
    return refuse(`seq ${targetSeq} is a user message; only a later user message can supersede it, and seq ${bySeq} is ${byNode.event.type}`)
  }

  const scope = typeof request.scope === 'string' ? request.scope.trim() : ''
  const kind = scope === '' ? 'superseded' : 'narrowed'
  const role = targetMessage.role === 'assistant' ? 'assistant' : 'user'
  const prefix = PREFIX_BY_TYPE[target.event.type] ?? 'u'
  const targetId = cardId(targetSeq, prefix)
  const yes = textOf(targetMessage.content)
  const existing = isCardText(yes) ? store.readLocal(String(session.id), targetId) : null
  const alreadyBy = typeof existing?.supersede?.bySeq === 'number' ? existing.supersede.bySeq : undefined
  // A tombstone may be upgraded when an even later message overrides it, but
  // never downgraded back to an older link.
  let chars
  if (isCardText(yes)) {
    if (alreadyBy === undefined) {
      return refuse(`seq ${targetSeq} is already a card with no supersession link (it was elided for size, not by context_supersede); nothing to upgrade`)
    }
    if (alreadyBy >= bySeq) {
      return { ok: true, id: targetId, by, kind: existing?.supersede?.kind ?? kind, chars: existing?.chars ?? 0, saved: 0, alreadyDone: true }
    }
    chars = typeof existing.chars === 'number' ? existing.chars : 0
  } else {
    if (!answeredAfter(session, targetSeq)) {
      return refuse('the target has not been answered yet; it is still a live instruction, so it is left verbatim')
    }
    chars = codePointLength(yes)
  }

  const tombstone = buildTombstoneCard({
    id: targetId,
    kind,
    byId: by,
    byGist: gist(byText),
    byTurn: byNode.event.data?.turn,
    scope: kind === 'narrowed' ? scope : undefined,
    reason: typeof request.reason === 'string' ? request.reason : undefined,
    chars,
    role,
  })

  // Save before rewriting, and only for a first record: on an upgrade the store
  // still holds the original text, which must never be replaced by a tombstone.
  if (existing === null) {
    store.save({
      id: targetId,
      sessionId: String(session.id),
      family: familyRoot(store.root, session),
      seq: targetSeq,
      kind: role,
      role: targetMessage.role,
      tool: '',
      turn: target.event.data?.turn ?? null,
      step: target.event.data?.step ?? null,
      chars,
      lines: yes.split('\n').length,
      at: clock.now(),
      text: yes,
    })
  }

  const rich = Array.isArray(targetMessage.content) ? targetMessage.content.filter(block => block?.type !== 'text') : []
  const content = [{ type: 'text', text: tombstone }, ...rich]
  // Shadow the node that is current *now*: an upgrade replaces the existing
  // tombstone, whose seq is later than the original message's seq.
  const shadowSeq = target.event.seq
  session.append(
    target.event.type,
    replacementData(target.event, content),
    { surfaceOp: { op: 'replace', startSeq: shadowSeq, endSeq: shadowSeq }, sourceEventSeqs: [shadowSeq] },
  )

  store.mark(String(session.id), targetId, {
    kind,
    byId: by,
    bySeq,
    byTurn: byNode.event.data?.turn ?? null,
    scope: kind === 'narrowed' ? scope : null,
    reason: typeof request.reason === 'string' ? request.reason : null,
    at: clock.now(),
  })

  const tombstoneChars = codePointLength(tombstone)
  const saved = chars - tombstoneChars
  const relation = kind === 'narrowed'
    ? 'recorded as narrowed: the statement still applies outside the scope'
    : 'recorded as superseded: the statement is no longer in force'
  return {
    ok: true,
    id: targetId,
    by,
    kind,
    chars,
    tombstoneChars,
    saved,
    grew: saved < 0,
    alreadyDone: false,
    note: saved < 0
      ? `${relation}; the tombstone is ${-saved} chars larger than the original — it buys correctness, not budget`
      : relation,
  }
}

/**
 * Advisory scan: user messages that *look* overridden but carry no tombstone.
 *
 * Deterministic and deliberately conservative — it only lists candidates whose
 * wording signals a change of mind, and never acts on them. The judgement
 * belongs to the model, which reads both messages; the plugin only makes sure
 * it knows they exist.
 *
 * @param {object} session live session.
 * @param {import('./store.js').OriginalStore} store originals store.
 * @param {{ limit?: number }} [options] scan options.
 * @returns {{ id: string, seq: number, turn: number | null, gist: string }[]} candidates.
 */
export function staleCandidates(session, store, options = {}) {
  const limit = options.limit ?? 5
  const pattern = /\b(?:instead|not\s+any\s*more|no\s+longer|never|revert|undo|ignore|cancel)\b|改为|改成|不要|不用|别|取消|撤回|作废|不再|以.{0,6}为准|不是.{0,8}而是/iu
  const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : []
  const found = []
  let newest = -1
  for (const seq of nodes) {
    let event
    try {
      event = session.eventAt(seq)
    } catch {
      continue
    }
    if (event?.type !== 'user/message') continue
    if (event.data?.source?.kind !== undefined && event.data.source.kind !== 'user') continue
    const text = textOf(event.data?.content)
    if (isCardText(text)) continue
    found.push({ seq, event, text })
    newest = seq
  }
  return found
    .filter(entry => entry.seq !== newest && pattern.test(entry.text))
    .slice(-limit)
    .map(entry => ({
      id: cardId(entry.seq, 'u'),
      seq: entry.seq,
      turn: entry.event.data?.turn ?? null,
      gist: gist(entry.text, 90),
    }))
}
