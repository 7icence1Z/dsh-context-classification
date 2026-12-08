/**
 * The rewrite pass: turn oversized L3 nodes into index cards.
 *
 * Contract with the session (enforced by `assertToolResultRewrite` in
 * dsh-session): a `tool/result` surface replacement may change **only**
 * `message.content`, must target exactly one current node, and must cite that
 * node through `sourceEventSeqs`. Everything else in the event is preserved,
 * so the tool call/result pairing, the error marker, and tool-private `meta`
 * survive unchanged.
 *
 * @module dsh-context-classification/surface
 */

import { CARD_OVERHEAD_CHARS } from './config.js'
import { buildCard, cardId, isCardText } from './cards.js'
import { codePointLength, lineCount, textOf } from './text.js'

/**
 * Index every `tool/call` in the log by call id, so a result can be labeled
 * with the tool that produced it.
 * @param {object} session live session.
 * @returns {Map<string, string>} callId → tool name.
 */
function toolNames(session) {
  const names = new Map()
  const events = Array.isArray(session.events) ? session.events : Array.isArray(session.log) ? session.log : []
  for (const event of events) {
    if (event?.type !== 'tool/call') continue
    const callId = event.data?.callId
    const name = event.data?.name
    if (typeof callId === 'string' && typeof name === 'string') names.set(callId, name)
  }
  return names
}

/**
 * Collect current surface `tool/result` nodes in surface order.
 * @param {object} session live session.
 * @returns {{ seq: number, event: object }[]} candidates.
 */
export function collectResults(session) {
  const found = []
  const nodes = Array.isArray(session?.surface?.nodes) ? [...session.surface.nodes] : []
  for (const seq of nodes) {
    let event
    try {
      event = session.eventAt(seq)
    } catch {
      continue
    }
    if (event?.type !== 'tool/result') continue
    found.push({ seq, event })
  }
  return found
}

/**
 * Decide one candidate's fate.
 * @param {object} input decision inputs.
 * @returns {{ cardify: boolean, reason: string, headChars: number, tailChars: number, savings: number }}
 */
export function decide(input) {
  const { text, isError, tool, indexFromEnd, config } = input
  const keep = { cardify: false, reason: '', headChars: 0, tailChars: 0, savings: 0 }
  if (isCardText(text)) return { ...keep, reason: 'already a card' }
  if (typeof tool === 'string' && config.protectedTools.includes(tool)) return { ...keep, reason: 'protected tool' }

  // Fast path: UTF-16 length is an upper bound on code-point length, so a short
  // string can be rejected without scanning it.
  const chars = text.length <= config.thresholdChars ? text.length : codePointLength(text)
  if (chars > config.hardLimitChars && config.hardLimitChars > 0) {
    const cardChars = config.hardLimitHeadChars + config.hardLimitTailChars + CARD_OVERHEAD_CHARS
    if (chars - cardChars < config.minSavingsChars) return { ...keep, reason: 'savings below minSavingsChars' }
    return { cardify: true, reason: 'above hard limit', headChars: config.hardLimitHeadChars, tailChars: config.hardLimitTailChars, savings: chars - cardChars }
  }
  if (indexFromEnd < config.keepRecentResults) return { ...keep, reason: 'recent result' }
  if (chars <= config.thresholdChars) return { ...keep, reason: 'below threshold' }
  const cardChars = config.headChars + config.tailChars + CARD_OVERHEAD_CHARS
  if (chars - cardChars < config.minSavingsChars) return { ...keep, reason: 'savings below minSavingsChars' }
  return { cardify: true, reason: '', headChars: config.headChars, tailChars: config.tailChars, savings: chars - cardChars }
}

/**
 * Run one rewrite pass over a session surface.
 *
 * Oldest candidates are rewritten first and the pass stops at
 * `maxCardsPerPass`, so one step never invalidates more of the prefix cache
 * than it must.
 *
 * @param {object} session live session whose surface is rewritten.
 * @param {ReturnType<import('./config.js').resolveConfig>} config resolved config.
 * @param {import('./store.js').OriginalStore} store originals store.
 * @param {{ now?: () => number }} [clock] time source, injectable for tests.
 * @returns {{ landed: object[], skipped: object[], charsSaved: number }} pass outcome.
 */
export function applyPass(session, config, store, clock = { now: () => Date.now() }) {
  const landed = []
  const skipped = []
  let charsSaved = 0
  if (!config.enabled) return { landed, skipped, charsSaved }

  const candidates = collectResults(session)
  if (candidates.length === 0) return { landed, skipped, charsSaved }
  const names = toolNames(session)
  const totals = candidates.length

  for (let index = 0; index < totals; index++) {
    if (landed.length >= config.maxCardsPerPass) break
    const { seq, event } = candidates[index]
    const indexFromEnd = totals - 1 - index
    let message
    try {
      message = session.deriveEventMessage(event)
    } catch {
      continue
    }
    if (message === null || message === undefined || message.role !== 'tool') continue
    const text = textOf(message.content)
    const tool = names.get(message.toolCallId) ?? names.get(message.source?.callId) ?? ''
    const verdict = decide({
      text,
      isError: message.isError === true,
      tool,
      indexFromEnd,
      config,
    })
    if (!verdict.cardify) {
      skipped.push({ seq, reason: verdict.reason })
      continue
    }

    const id = cardId(seq)
    const chars = codePointLength(text)
    store.save({
      id,
      sessionId: String(session.id),
      seq,
      callId: message.toolCallId ?? message.source?.callId ?? '',
      tool,
      isError: message.isError === true,
      turn: event.data?.turn ?? null,
      step: event.data?.step ?? null,
      chars,
      lines: lineCount(text),
      at: clock.now(),
      text,
    })

    const cardText = buildCard({
      id,
      tool,
      chars,
      lines: lineCount(text),
      turn: event.data?.turn,
      step: event.data?.step,
      text,
      headChars: verdict.headChars,
      tailChars: verdict.tailChars,
    })
    // Defensive convergence check: a card that is not smaller than its trigger
    // would replace one node with a worse one and re-trigger forever.
    const cardChars = codePointLength(cardText)
    if (cardChars >= chars) {
      skipped.push({ seq, reason: 'card would not be smaller than the result' })
      continue
    }
    // Non-text blocks (images, structured payloads) stay visible after the
    // card: the lane only elides text it can give back verbatim.
    const rich = Array.isArray(message.content) ? message.content.filter(block => block?.type !== 'text') : []
    const content = [{ type: 'text', text: cardText }, ...rich]

    session.append(
      'tool/result',
      { ...event.data, message: { ...event.data.message, content } },
      { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] },
    )

    landed.push({ id, seq, tool, chars, cardChars, turn: event.data?.turn ?? null })
    charsSaved += chars - cardChars
  }
  return { landed, skipped, charsSaved }
}
