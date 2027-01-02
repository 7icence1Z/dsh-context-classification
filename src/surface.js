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

import { familyRoot } from './scope.js'
import { adaptiveCard, cardHeader, focusTerms, importance, reductions } from './adaptive.js'
import { CARD_OVERHEAD_CHARS } from './config.js'
import { buildCard, cardId, isCardText } from './cards.js'
import { codePointLength, lineCount, textOf } from './text.js'
import { pendingExpansions } from './restore.js'
import { archiveStatus } from './integrity.js'
import { promoteRelevantItems } from './context-router.js'

// A bounded evidence page must reach the reader at least once. Do not make
// callers recall a recall result or a freshly read source page immediately.
const PAGED_EVIDENCE = new Set(['context_recall','research_read','research_reference','research_status','research_explore','research_implement','research_evaluate','research_profile','worker_source','worker_diagnostic'])
const FRESH_EVIDENCE_CHARS = 24576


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
  // Reserve metadata and a threshold-relative saving before allocating excerpts.
  // Runtime policy may lower the threshold below the configured excerpt size.
  const savingsFloor = Math.min(config.minSavingsChars, Math.max(1, Math.floor(config.thresholdChars * 0.2)))
  const configuredExcerpts = config.headChars + config.tailChars
  const excerptBudget = Math.min(configuredExcerpts, Math.max(0, chars - CARD_OVERHEAD_CHARS - savingsFloor))
  const headChars = excerptBudget === configuredExcerpts ? config.headChars
    : configuredExcerpts === 0 ? 0 : Math.floor(excerptBudget * config.headChars / configuredExcerpts)
  const tailChars = excerptBudget - headChars
  const cardChars = excerptBudget + CARD_OVERHEAD_CHARS
  if (chars - cardChars < savingsFloor) return { ...keep, reason: 'savings below adaptive minimum' }
  return { cardify: true, reason: '', headChars, tailChars, savings: chars - cardChars, savingsFloor }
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
/**
 * Total characters on the surface, split into "everything" and L3.
 * @param {object} session live session.
 * @returns {{ all: number, tool: number }} character counts.
 */
function surfaceChars(session, suffixes) {
  const nodes = Array.isArray(session?.surface?.nodes) ? [...session.surface.nodes] : []
  let all = 0
  let tool = 0
  let cards = 0
  for (const seq of nodes.reverse()) {
    let event
    try {
      event = session.eventAt(seq)
    } catch {
      continue
    }
    let message
    try {
      message = session.deriveEventMessage(event)
    } catch {
      continue
    }
    if (message === null || message === undefined) continue
    const text = textOf(message.content)
    const chars = codePointLength(text)
    if (suffixes && message.role === 'tool' && isCardText(text)) suffixes.set(seq, all)
    all += chars
    if (message.role === 'tool') {
      tool += chars
      if (cardHeader(text)) cards += chars
    }
  }
  return { all, tool, cards }
}

function replaceText(session, { seq, event, message }, text) {
  const rich = Array.isArray(message.content) ? message.content.filter(block => block?.type !== 'text') : []
  session.append(
    'tool/result',
    { ...event.data, message: { ...event.data.message, content: [{ type: 'text', text }, ...rich] } },
    { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] },
  )
}

/**
 * Run one rewrite pass over a session surface.
 *
 * Two passes, because they answer different questions:
 *
 * 1. **Threshold** — one result is an outlier (a 200 KB dump). Card it with its
 *    head and tail, because that is what the model was reading.
 * 2. **Budget** — L3 as a lane has outgrown its share of the window, through a
 *    long tail of medium results no per-item threshold would ever touch. Card
 *    the oldest ones as stubs: no excerpt, just the recall id.
 *
 * Both respect `maxCardsPerPass`, `keepRecentResults`, `protectedTools`, and a
 * savings floor, so one step never invalidates more of the prefix cache than it
 * must, and never replaces a node with something bigger.
 *
 * @param {object} session live session whose surface is rewritten.
 * @param {ReturnType<import('./config.js').resolveConfig>} config resolved config.
 * @param {import('./store.js').OriginalStore} store originals store.
 * @param {{ now?: () => number }} [clock] time source, injectable for tests.
 * @returns {{ landed: object[], skipped: object[], charsSaved: number }} pass outcome.
 */
export function applyPass(session, config, store, clock = { now: () => Date.now() }) {
  const acc = { landed: [], skipped: [], charsSaved: 0 }
  if (!config.enabled) return acc


  const candidates = collectResults(session)
  if (candidates.length === 0) return acc
  const names = toolNames(session)
  const totals = candidates.length
  const expanded = pendingExpansions(session)

  /**
   * Replace one candidate with its card, or record why that was refused.
   * @param {{ seq: number, event: object, message: object, tool: string, text: string,
   *   headChars: number, tailChars: number, reason: string, savingsFloor?: number }} input the rewrite.
   * @returns {number} characters removed from the surface, or 0 when nothing landed.
   */
  /** Cards already on the surface, for the per-session cap. */
  let cardsOnSurface = 0

  const land = ({ seq, event, message, tool, text, headChars, tailChars, reason, rank, duplicate, savingsFloor = config.minSavingsChars }) => {
    if (expanded?.has(seq)) return 0
    if (acc.landed.length >= config.maxCardsPerPass) return 0
    if (config.maxCardsPerSession > 0 && cardsOnSurface >= config.maxCardsPerSession) {
      acc.skipped.push({ seq, reason: 'session card limit reached' })
      return 0
    }
    const id = cardId(seq)
    const chars = codePointLength(text)
    const lines = lineCount(text)
    const adaptive = rank && adaptiveCard({ id, tool, chars, lines, text, headChars, tailChars, rank, duplicate, semanticLane: rank.semanticLane })
    const cardText = adaptive?.text ?? buildCard({
      id,
      tool,
      chars,
      lines,
      turn: event.data?.turn,
      step: event.data?.step,
      text,
      headChars,
      tailChars,
    })
    // Defensive convergence check: a card that is not smaller than its trigger
    // would replace one node with a worse one and re-trigger forever.
    const cardChars = codePointLength(cardText)
    if (cardChars >= chars) {
      acc.skipped.push({ seq, reason: 'card would not be smaller than the result' })
      return 0
    }
    const saved = chars - cardChars
    if (saved < (reason === 'over L3 budget' ? config.minStubSavings : savingsFloor)) {
      acc.skipped.push({ seq, reason: 'savings below the floor for this pass' })
      return 0
    }
    const savedArchive = store.save({
      id,
      // Filed under the session that produced it. A family index shares reads
      // through the store's directory scan, but two logs can reuse the same seq,
      // and a seq-only name in one shared directory would overwrite silently.
      sessionId: String(session.id),
      // Stamped so a family read can prove the record came from its lineage;
      // without it the record stays readable by its own session only.
      family: familyRoot(store.root, session),
      seq,
      callId: message.toolCallId ?? message.source?.callId ?? '',
      tool,
      isError: message.isError === true,
      turn: event.data?.turn ?? null,
      step: event.data?.step ?? null,
      chars,
      cardChars,
      lines,
      at: clock.now(),
      text,
    })
    if (savedArchive?.written === false) {
      const existing = store.readLocal(String(session.id), id)
      if (archiveStatus(existing, id, session.id) === 'invalid' || existing.text !== text || existing.callId !== (message.toolCallId ?? message.source?.callId ?? '')) {
        acc.skipped.push({ seq, reason: 'archive mismatch' })
        return 0
      }
    }
    // Non-text blocks (images, structured payloads) stay visible after the
    // card: the lane only elides text it can give back verbatim.
    replaceText(session, { seq, event, message }, cardText)
    cardsOnSurface += 1
    acc.landed.push({ id, seq, tool, chars, cardChars, turn: event.data?.turn ?? null, reason,
      ...(rank && { tier: adaptive.tier, importance: rank.score, signals: rank.reasons, semanticLane: rank.semanticLane }) })
    acc.charsSaved += saved
    return saved
  }

  /** Read one candidate back as text, or null when it is not a tool result. */
  const read = (seq, event) => {
    let message
    try {
      message = session.deriveEventMessage(event)
    } catch {
      return null
    }
    if (message === null || message === undefined || message.role !== 'tool') return null
    return {
      seq,
      event,
      message,
      tool: names.get(message.toolCallId) ?? names.get(message.source?.callId) ?? '',
      text: textOf(message.content),
    }
  }

  // Count the cards already on the surface once, for the per-session cap.
  for (const seq of session.surface.nodes) {
    let message
    try {
      message = session.deriveEventMessage(session.eventAt(seq))
    } catch {
      continue
    }
    const text = message === null || message === undefined ? undefined : textOf(message.content)
    if (text !== undefined && isCardText(text)) cardsOnSurface += 1
  }

  // Rank within each pass; never move the actual tool calls on the surface.
  const terms = config.adaptiveCards ? focusTerms(session) : []
  const entries = []
  const seen = new Map()
  const bySeq = new Map()
  for (let index = totals - 1; index >= 0; index--) {
    const { seq, event } = candidates[index]
    const found = read(seq, event)
    if (!found) continue
    found.age = totals - 1 - index
    if (config.adaptiveCards && !isCardText(found.text) && !config.protectedTools.includes(found.tool)) {
      // Use exact equality within this pass. Keep the last occurrence of each
      // outcome, and never conflate a success with an error or a rich result.
      if (found.tool && Array.isArray(found.message.content) && found.message.content.every(block => block?.type === 'text')) {
        const key = `${found.message.isError === true}:${found.tool}`
        const texts = seen.get(key) ?? new Set()
        found.duplicate = texts.has(found.text)
        texts.add(found.text)
        seen.set(key, texts)
      }
      found.rank = importance(found, terms)
      found.rank.semanticLane = promoteRelevantItems([{ ...found, archived: found.duplicate }], terms, { keepRecent: config.keepRecentResults })[0].lane
    }
    entries.push(found)
    bySeq.set(seq, found)
  }
  entries.reverse()
  // Preserve the latest tool batch's bounded evidence pages, not all pages
  // forever. Older pages remain eligible for both threshold and budget passes.
  const freshEvidence = new Set()
  const last = entries.at(-1)?.event.data
  let evidenceRemaining = FRESH_EVIDENCE_CHARS
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]
    if (entry.event.data.turn !== last?.turn || entry.event.data.step !== last?.step) break
    if (!PAGED_EVIDENCE.has(entry.tool) || isCardText(entry.text)) continue
    const chars = codePointLength(entry.text)
    if (chars <= evidenceRemaining) {
      freshEvidence.add(entry.seq)
      evidenceRemaining -= chars
    }
  }
  const pending = []
  for (const found of entries) {
    const { seq } = found
    if(freshEvidence.has(seq)){acc.skipped.push({seq,reason:'fresh bounded evidence'});continue}
    const verdict = decide({
      text: found.text,
      isError: found.message.isError === true,
      tool: found.tool,
      indexFromEnd: found.age,
      config,
    })
    if (!verdict.cardify) {
      acc.skipped.push({ seq, reason: verdict.reason })
      continue
    }
    pending.push({ found, verdict })
  }
  if (config.adaptiveCards) pending.sort((a, b) => {
    const hard = Number(b.verdict.reason === 'above hard limit') - Number(a.verdict.reason === 'above hard limit')
    return hard || a.found.rank.score - b.found.rank.score || b.verdict.savings - a.verdict.savings
  })
  for (const { found, verdict } of pending) {
    if (acc.landed.length >= config.maxCardsPerPass) break
    land({ ...found, headChars: verdict.headChars, tailChars: verdict.tailChars, savingsFloor: verdict.savingsFloor, reason: 'above threshold' })
  }

  // Pass 2 — lane budget: L3 as a whole has outgrown its share of the window.
  if (config.l3BudgetShare > 0) {
    const sizes = surfaceChars(session)
    const ceiling = Math.floor((sizes.all * config.l3BudgetShare) / 100)
    let over = sizes.tool - ceiling
    if (over > 0) {
      const fresh = collectResults(session)
      const freshNames = toolNames(session)
      // Cache economics. Rewriting a historical node invalidates the provider's
      // prefix cache from that node onward, so the next request re-prefills the
      // whole tail once, while the saving is collected on every request after
      // it. Skip a rewrite whose tail is more than `cacheFactor` times the size
      // it would free: the break-even is then beyond the turns most sessions
      // still have, and shortening the window would cost more than it saves.
      const estimates = fresh.map(entry => {
        try {
          const message = session.deriveEventMessage(entry.event)
          return Math.max(0, codePointLength(textOf(message?.content)) - CARD_OVERHEAD_CHARS)
        } catch {
          return 0
        }
      })
      const tailChars = new Array(fresh.length + 1).fill(0)
      for (let index = fresh.length - 1; index >= 0; index--) {
        tailChars[index] = tailChars[index + 1] + estimates[index]
      }
      const order = fresh.map((item, index) => ({ index, rank: bySeq.get(item.seq)?.rank }))
      if (config.adaptiveCards) order.sort((a, b) => (a.rank?.score ?? 101) - (b.rank?.score ?? 101)
        || estimates[b.index] - estimates[a.index])
      for (const { index } of order) {
        if (over <= 0) break
        if (acc.landed.length >= config.maxCardsPerPass) break
        if (fresh.length - 1 - index < config.keepRecentResults) continue
        const { seq, event } = fresh[index]
        if(freshEvidence.has(seq))continue
        let message
        try {
          message = session.deriveEventMessage(event)
        } catch {
          continue
        }
        if (message === null || message === undefined || message.role !== 'tool') continue
        const text = textOf(message.content)
        if (isCardText(text)) continue
        const tool = freshNames.get(message.toolCallId) ?? freshNames.get(message.source?.callId) ?? ''
        if (tool !== '' && config.protectedTools.includes(tool)) continue
        if (config.cacheAware && tailChars[index + 1] > estimates[index] * config.cacheFactor) {
          acc.skipped.push({ seq, reason: 'cache: tail larger than the saving' })
          continue
        }
        const saved = land({ ...bySeq.get(seq), seq, event, message, tool, text, headChars: 0, tailChars: 0, reason: 'over L3 budget' })
        if (saved > 0) over -= saved
      }
    }
  }

  // Revisit only cards that existed at entry. New cards have a full request
  // to be useful, and reductions never create another original or recall id.
  if (config.adaptiveCards && config.cardBudgetShare > 0 && acc.landed.length < config.maxCardsPerPass
      && entries.some(entry => isCardText(entry.text))) {
    const suffixes = new Map()
    const { all, cards } = surfaceChars(session, suffixes)
    const plans = reductions(session, entries, config, store, terms, { total: all, used: cards, suffixes,
      remaining: config.maxCardsPerPass - acc.landed.length })
    for (const { entry, id, tier, next, saved, rank } of plans) {
      replaceText(session, entry, next)
      acc.charsSaved += saved
      acc.landed.push({ id, seq: entry.seq, tool: entry.tool, chars: codePointLength(entry.text), cardChars: codePointLength(next),
        turn: entry.event.data?.turn ?? null, reason: 'over card budget', tier, importance: rank.score, signals: rank.reasons,
        semanticLane: rank.semanticLane })
    }
  }
  return acc
}
